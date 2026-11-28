// C1: weekly summaries for WeChat, in the family's language.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path'), { DatabaseSync } = require('node:sqlite');
const { startApp } = require('./helpers');
let A; before(async () => { A = await startApp(); }); after(() => A.stop());

test('a summary counts this week against last week, names strong and weak topics, and links to the app', async () => {
  const f = await A.family('s1@ex.com', 'Leo');
  const ans = (qid, given) => A.call(f.cookie, '/api/answer', { method: 'POST', body: { childId: f.child, qid, given, ms: 2000 } });
  for (let i = 0; i < 5; i++) await ans('m5-002', '30');   // Percentages: 5/5
  for (let i = 0; i < 3; i++) await ans('m5-001', '1/2');  // Fractions: 0/3
  const old = await ans('m5-003', '30'); // move one answer to last week
  const db = new DatabaseSync(path.join(A.dir, 't.db')); db.prepare('UPDATE attempts SET day=? WHERE id=?').run(new Date(Date.now() - 9 * 864e5).toISOString().slice(0, 10), old.json.attemptId); db.close();
  const en = (await A.call(f.cookie, `/api/children/${f.child}/summary?lang=en`)).json.text;
  assert.match(en, /^UPlus Ascend weekly summary: Leo \(Year 5\)/);
  assert.match(en, /• 8 questions on 1 day \(last week: 1\)/);
  assert.match(en, /• Accuracy 63% \(last week: 100%\)/);
  assert.match(en, /• Strongest: Maths · Percentages \(100%\)/);
  assert.match(en, /• To work on: Maths · Fractions \(0%\)/);
  assert.match(en, /• 1 question waiting in "My mistakes"/);
  assert.match(en, /See more: http:\/\/127\.0\.0\.1:\d+\/$/);
  const zh = (await A.call(f.cookie, `/api/children/${f.child}/summary?lang=zh`)).json.text;
  assert.match(zh, /^优加进阶 每周学习小结：Leo（五年级）/); assert.match(zh, /需要加强：数学 · Fractions（0%）/);
});

test('a child who did not practise gets an encouraging line; other families cannot read it', async () => {
  const f = await A.family('s2@ex.com', 'Ava'), g = await A.family('s3@ex.com');
  assert.match((await A.call(f.cookie, `/api/children/${f.child}/summary`)).json.text, /Ava didn't practise this week/);
  assert.equal((await A.call(g.cookie, `/api/children/${f.child}/summary`)).status, 404);
});

test('admins get every family with access, in the language each family uses', async () => {
  const f = await A.family('s4@ex.com', 'Mei'), admin = await A.login('admin@uplus.test', 'admin123');
  await A.call(f.cookie, '/api/account', { method: 'PATCH', body: { lang: 'zh' } });
  assert.equal((await A.call(f.cookie, '/api/me')).json.user.lang, 'zh');
  const all = (await A.call(admin, '/api/admin/summaries')).json.families, mei = all.find(x => x.email === 's4@ex.com');
  assert.equal(mei.lang, 'zh'); assert.match(mei.children[0].text, /^优加进阶/);
  const forced = (await A.call(admin, '/api/admin/summaries?lang=en')).json.families.find(x => x.email === 's4@ex.com');
  assert.match(forced.children[0].text, /^UPlus Ascend/);
  assert.equal((await A.call(f.cookie, '/api/admin/summaries')).status, 403);
});

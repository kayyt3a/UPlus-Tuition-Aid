// "Marked wrong?" reports: families flag a result, the admin accepts or dismisses it, and accepted answers are fixed for everyone.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./helpers');
let A; before(async () => { A = await startApp(); }); after(() => A.stop());

test('accepting a reported answer adds it to the question and corrects every child who gave it', async () => {
  const one = await A.family('r1@ex.com'), two = await A.family('r2@ex.com'), admin = await A.login('admin@uplus.test', 'admin123');
  const ans = (f, given) => A.call(f.cookie, '/api/answer', { method: 'POST', body: { childId: f.child, qid: 'm5-002', given, ms: 3000 } }); // "What is 15% of 200?" answer 30
  const a1 = await ans(one, '30.0'), a2 = await ans(two, '30.0'), a3 = await ans(two, '29');
  assert.equal(a1.json.correct, false); assert.ok(a1.json.attemptId);
  assert.equal((await A.call(two.cookie, '/api/reports', { method: 'POST', body: { childId: one.child, qid: 'm5-002', attemptId: a1.json.attemptId, reason: 'marked' } })).status, 404, 'cannot report for another family');
  assert.equal((await A.call(one.cookie, '/api/reports', { method: 'POST', body: { childId: one.child, qid: 'm5-002', attemptId: a1.json.attemptId, reason: 'marked', note: '30.0 is the same as 30' } })).status, 200);
  assert.equal((await A.call(one.cookie, '/api/admin/reports')).status, 403);
  assert.equal((await A.call(admin, '/api/me')).json.openReports, 1);
  const list = (await A.call(admin, '/api/admin/reports')).json.reports; assert.equal(list.length, 1);
  assert.deepEqual([list[0].given, list[0].reason, list[0].note, list[0].same], ['30.0', 'marked', '30.0 is the same as 30', 2]);
  const acc = await A.call(admin, `/api/admin/reports/${list[0].id}/accept`, { method: 'POST', body: {} });
  assert.equal(acc.status, 200); assert.equal(acc.json.flipped, 2, 'both children with "30.0" are corrected; "29" stays wrong');
  const stats = async f => (await A.call(f.cookie, `/api/children/${f.child}/stats`)).json.stats;
  assert.equal((await stats(one)).right, 1); assert.equal((await stats(two)).right, 1);
  assert.equal((await ans(one, '30.0')).json.correct, true, 'the answer is now accepted');
  assert.equal((await A.call(admin, '/api/me')).json.openReports, 0);
});

test('a multiple-choice report can change the answer key; dismissed reports change nothing', async () => {
  const f = await A.family('r3@ex.com'), admin = await A.login('admin@uplus.test', 'admin123');
  const a = await A.call(f.cookie, '/api/answer', { method: 'POST', body: { childId: f.child, qid: 'e5-001', given: 'The cat chased the mouse.', ms: 3000 } });
  assert.equal(a.json.correct, false);
  await A.call(f.cookie, '/api/reports', { method: 'POST', body: { childId: f.child, qid: 'e5-001', attemptId: a.json.attemptId, reason: 'marked' } });
  await A.call(f.cookie, '/api/reports', { method: 'POST', body: { childId: f.child, qid: 'e5-001', attemptId: a.json.attemptId, reason: 'marked' } }); // duplicate is ignored
  let list = (await A.call(admin, '/api/admin/reports')).json.reports; assert.equal(list.length, 1);
  assert.equal((await A.call(admin, `/api/admin/reports/${list[0].id}/dismiss`, { method: 'POST', body: {} })).status, 200);
  assert.equal((await A.call(f.cookie, `/api/children/${f.child}/stats`)).json.stats.right, 0);
  const b = await A.call(f.cookie, '/api/answer', { method: 'POST', body: { childId: f.child, qid: 'e5-001', given: 'The cat chased the mouse.', ms: 3000 } });
  await A.call(f.cookie, '/api/reports', { method: 'POST', body: { childId: f.child, qid: 'e5-001', attemptId: b.json.attemptId, reason: 'question' } });
  list = (await A.call(admin, '/api/admin/reports')).json.reports;
  await A.call(admin, `/api/admin/reports/${list[0].id}/accept`, { method: 'POST', body: {} });
  const q = (await A.call(admin, '/api/admin/questions?q=passive')).json.questions.find(x => x.id === 'e5-001');
  assert.equal(q.answer[0], 'The cat chased the mouse.', 'the reported option becomes the answer key');
});

test('handwritten answers are not stored; accepting fixes only that result', async () => {
  const f = await A.family('r4@ex.com'), admin = await A.login('admin@uplus.test', 'admin123');
  const a = await A.call(f.cookie, '/api/answer', { method: 'POST', body: { childId: f.child, qid: 'm5-w01', selfCorrect: false, ms: 3000 } });
  await A.call(f.cookie, '/api/reports', { method: 'POST', body: { childId: f.child, qid: 'm5-w01', attemptId: a.json.attemptId, reason: 'marked' } });
  const list = (await A.call(admin, '/api/admin/reports')).json.reports; assert.equal(list[0].given, null);
  assert.equal((await A.call(admin, `/api/admin/reports/${list[0].id}/accept`, { method: 'POST', body: {} })).json.flipped, 1);
});

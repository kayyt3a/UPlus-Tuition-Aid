// F1: answers Claude wrote itself get a second, independent check; disagreements are held back until the admin chooses.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { toNumber, sameAnswer } = require('../server/extract');
const { startFakeClaude } = require('./fake-claude');
const { startApp } = require('./helpers');

test('numbers in different forms count as the same answer', () => {
  assert.equal(toNumber('3/4'), 0.75); assert.equal(toNumber('2 3/4'), 2.75); assert.equal(toNumber('75%'), 75); assert.equal(toNumber('$1,200'), 1200); assert.equal(toNumber('24 cm²'), 24); assert.equal(toNumber('seven'), null);
  assert.ok(sameAnswer({ type: 'short', answer: ['3/4'] }, '0.75'));
  assert.ok(sameAnswer({ type: 'short', answer: ['24'] }, '24 cm²'));
  assert.ok(sameAnswer({ type: 'short', answer: ['Paris'] }, ' paris '));
  assert.ok(!sameAnswer({ type: 'short', answer: ['12'] }, '15'));
  assert.ok(sameAnswer({ type: 'mc', answer: ['B'] }, 'B')); assert.ok(!sameAnswer({ type: 'mc', answer: ['B'] }, 'b'));
});

const replies = []; let fake, A;
before(async () => { fake = await startFakeClaude(replies); A = await startApp({ ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: fake.url }); });
after(() => { A.stop(); fake.close(); });
const item = (o) => ({ subject: 'Maths', topic: 'Check', type: 'short', explain: '', answer_from_booklet: false, has_figure: false, page: 1, ...o });

test('disagreements are hidden from students until the admin picks an answer', async () => {
  const admin = await A.login('admin@uplus.test', 'admin123'), fam = await A.family('v1@ex.com');
  replies.push([item({ q: 'Verify A: which is prime?', type: 'mc', options: ['4', '7'], answer: ['7'] }), item({ q: 'Verify B: 1/2 + 1/4?', answer: ['3/4'] }),
    item({ q: 'Verify C: 3 x 4?', answer: ['15'] }), item({ q: 'Verify D: from the key', answer: ['9'], answer_from_booklet: true })]);
  replies.push([{ i: 0, answer: '7' }, { i: 1, answer: '0.75' }, { i: 2, answer: '12' }]); // the second check
  const up = await fetch(A.base + '/api/admin/import?year=Year%209&subject=Maths&name=Check.pdf', { method: 'POST', headers: { cookie: admin, 'content-type': 'application/pdf' }, body: Buffer.from('%PDF-1.4 t') }).then(r => r.json());
  assert.equal(up.added, 4); assert.equal(up.disputed, 1);
  const live = async () => (await A.call(fam.cookie, `/api/questions?childId=${fam.child}&year=Year%209&n=40`)).json.questions.map(q => q.q).sort();
  assert.deepEqual(await live(), ['Verify A: which is prime?', 'Verify B: 1/2 + 1/4?', 'Verify D: from the key'], 'the disputed question is hidden');
  const b = (await A.call(admin, '/api/admin/imports/' + up.batch)).json, byQ = Object.fromEntries(b.questions.map(q => [q.q.slice(0, 8), q]));
  assert.equal(byQ['Verify A'].imp.verified, true); assert.equal(byQ['Verify B'].imp.verified, true); assert.equal(byQ['Verify D'].imp.verified, undefined);
  assert.equal(byQ['Verify C'].imp.disputed, '12');
  assert.equal((await A.call(admin, '/api/admin/imports')).json.imports.find(i => i.batch === up.batch).marked, 3, 'AI answers and the dispute are marked');
  assert.equal((await A.call(admin, `/api/admin/questions/${byQ['Verify C'].id}/use-second`, { method: 'POST', body: {} })).status, 200);
  assert.ok((await live()).includes('Verify C: 3 x 4?'), 'live once resolved');
  const c = (await A.call(admin, '/api/admin/imports/' + up.batch)).json.questions.find(q => q.id === byQ['Verify C'].id);
  assert.deepEqual(c.answer, ['12']); assert.equal(c.imp.disputed, undefined); assert.equal(c.imp.aiAnswer, false);
});

test('if the second check fails, the import still works and answers keep their "check it" marker', async () => {
  const admin = await A.login('admin@uplus.test', 'admin123');
  replies.push([item({ q: 'Verify E: 10 - 3?', answer: ['7'] })]); replies.push('not json at all');
  const up = await fetch(A.base + '/api/admin/import?year=Year%209&subject=Maths&name=Check2.pdf', { method: 'POST', headers: { cookie: admin, 'content-type': 'application/pdf' }, body: Buffer.from('%PDF-1.4 t') }).then(r => r.json());
  assert.equal(up.added, 1); assert.equal(up.disputed, 0);
  const q = (await A.call(admin, '/api/admin/imports/' + up.batch)).json.questions[0]; assert.equal(q.imp.aiAnswer, true); assert.equal(q.imp.verified, undefined);
});

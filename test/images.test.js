// A1: pictures in questions — upload checks, who can see them, and the AI marker receives them.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { startApp } = require('./helpers');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const seen = []; let capture, A;
before(async () => {
  capture = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { seen.push(JSON.parse(b));
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ content: [{ type: 'text', text: '{"readable":true,"correct":true,"feedback":"Good."}' }] })); }); });
  await new Promise(ok => capture.listen(0, '127.0.0.1', ok));
  A = await startApp({ ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${capture.address().port}` });
});
after(() => { A.stop(); capture.close(); });
const upload = (cookie, body, type = 'image/png') => fetch(A.base + '/api/admin/images', { method: 'POST', headers: { cookie, 'content-type': type }, body }).then(async r => ({ status: r.status, json: await r.json() }));

test('only admins upload, and only real pictures are accepted', async () => {
  const admin = await A.login('admin@uplus.test', 'admin123'), parent = await A.login('parent@uplus.test', 'parent123');
  assert.equal((await upload(parent, PNG)).status, 403);
  assert.equal((await upload(admin, Buffer.from('<script>alert(1)</script>'))).status, 400, 'a file pretending to be a PNG is refused');
  const r = await upload(admin, PNG); assert.equal(r.status, 200); assert.match(r.json.name, /^[a-f0-9]{32}\.png$/);
});

test('a question keeps its picture; signed-in users can view it; the marker sees it', async () => {
  const admin = await A.login('admin@uplus.test', 'admin123'), fam = await A.family('i1@ex.com');
  const name = (await upload(admin, PNG)).json.name;
  const made = await A.call(admin, '/api/admin/questions', { method: 'POST', body: { year: 'Year 5', subject: 'Maths', topic: 'Shapes', type: 'written', q: 'Describe the shape in the picture.', answer: ['A square'], img: name } });
  assert.equal(made.status, 200);
  const bogus = await A.call(admin, '/api/admin/questions', { method: 'POST', body: { year: 'Year 5', subject: 'Maths', topic: 'Shapes', type: 'short', q: 'Bogus picture', answer: ['1'], img: '../../etc/passwd' } });
  assert.equal(bogus.status, 200); assert.equal((await A.call(admin, '/api/admin/questions?q=Bogus')).json.questions[0].img, undefined, 'unknown picture names are dropped');
  const qs = (await A.call(fam.cookie, `/api/questions?childId=${fam.child}&year=Year%205&topic=Shapes&n=10`)).json.questions;
  assert.equal(qs.find(q => q.id === made.json.id).img, name);
  const pic = await fetch(`${A.base}/img/${name}`, { headers: { cookie: fam.cookie } }); assert.equal(pic.status, 200); assert.equal(pic.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await pic.arrayBuffer()), PNG);
  assert.equal((await fetch(`${A.base}/img/${name}`)).status, 401, 'not without signing in');
  assert.equal((await fetch(`${A.base}/img/..%2F..%2Fuplus.db`, { headers: { cookie: fam.cookie } })).status, 404);
  const a = await A.call(fam.cookie, '/api/answer', { method: 'POST', body: { childId: fam.child, qid: made.json.id, given: 'It is a square', ms: 3000 } });
  assert.equal(a.json.correct, true);
  const sent = seen.at(-1).messages[0].content; assert.equal(sent.filter(c => c.type === 'image').length, 1, 'the question picture went to the marker');
  assert.equal(sent.find(c => c.type === 'image').source.data, PNG.toString('base64'));
});

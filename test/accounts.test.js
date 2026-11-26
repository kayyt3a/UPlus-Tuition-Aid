// Accounts for real families: consent, password change, admin reset links, admin accounts, child and account removal, backups, security headers.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');

let app, base;
before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uplus-acct-')), port = 43000 + Math.floor(Math.random() * 2000);
  base = `http://127.0.0.1:${port}`;
  app = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'server', 'index.js')], {
    env: { ...process.env, PORT: String(port), DB_FILE: path.join(dir, 't.db'), BACKUP_DIR: path.join(dir, 'b'), NODE_ENV: '', ADMIN_EMAIL: '', ADMIN_PASSWORD: '', RATE_LIMIT: 'off', ANTHROPIC_API_KEY: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((ok, no) => { app.stdout.on('data', d => /UPlus running/.test(d) && ok()); app.on('exit', c => no(new Error('server exited with ' + c))); });
});
after(() => app && app.kill());

async function call(cookie, p, { method = 'GET', body } = {}) {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = {}; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, headers: r.headers, cookie: (r.headers.get('set-cookie') || '').split(';')[0], text };
}
const login = async (email, password) => { const r = await call(null, '/api/login', { method: 'POST', body: { email, password } }); return r.status === 200 ? r.cookie : null; };
const signup = (email, consent = true) => call(null, '/api/signup', { method: 'POST', body: { name: 'Parent ' + email, email, password: 'password-1', code: 'UPLUS', consent } });

test('signup requires agreeing to the privacy notice', async () => {
  assert.equal((await signup('noconsent@ex.com', false)).status, 400);
  const r = await signup('yes@ex.com'); assert.equal(r.status, 200);
});

test('a parent can change their password; other devices are signed out', async () => {
  await signup('pw@ex.com');
  const a = await login('pw@ex.com', 'password-1'), b = await login('pw@ex.com', 'password-1');
  assert.equal((await call(a, '/api/account/password', { method: 'POST', body: { current: 'wrong', next: 'new-password-2' } })).status, 400);
  assert.equal((await call(a, '/api/account/password', { method: 'POST', body: { current: 'password-1', next: 'short' } })).status, 400);
  assert.equal((await call(a, '/api/account/password', { method: 'POST', body: { current: 'password-1', next: 'new-password-2' } })).status, 200);
  assert.equal((await call(a, '/api/me')).status, 200, 'this device stays signed in');
  assert.equal((await call(b, '/api/me')).status, 401, 'the other device is signed out');
  assert.equal(await login('pw@ex.com', 'password-1'), null);
  assert.ok(await login('pw@ex.com', 'new-password-2'));
});

test('an admin reset link sets a new password once, then stops working', async () => {
  await signup('forgot@ex.com'); const admin = await login('admin@uplus.test', 'admin123'), parent = await login('forgot@ex.com', 'password-1');
  const fam = (await call(admin, '/api/admin/families')).json.families.find(f => f.email === 'forgot@ex.com');
  assert.equal((await call(parent, '/api/admin/reset-link', { method: 'POST', body: { userId: fam.id } })).status, 403, 'parents cannot make links');
  const r = await call(admin, '/api/admin/reset-link', { method: 'POST', body: { userId: fam.id } });
  assert.equal(r.status, 200); const token = /#reset=([a-f0-9]+)$/.exec(r.json.link)[1];
  assert.equal((await call(null, '/api/reset', { method: 'POST', body: { token, password: 'short' } })).status, 400);
  assert.equal((await call(null, '/api/reset', { method: 'POST', body: { token, password: 'brand-new-pass' } })).status, 200);
  assert.equal((await call(parent, '/api/me')).status, 401, 'old sessions end after a reset');
  assert.equal((await call(null, '/api/reset', { method: 'POST', body: { token, password: 'another-pass-1' } })).status, 400, 'link is single-use');
  assert.ok(await login('forgot@ex.com', 'brand-new-pass'));
  // a newer link replaces an older unused one
  const l1 = (await call(admin, '/api/admin/reset-link', { method: 'POST', body: { userId: fam.id } })).json.link, l2 = (await call(admin, '/api/admin/reset-link', { method: 'POST', body: { userId: fam.id } })).json.link;
  assert.equal((await call(null, '/api/reset', { method: 'POST', body: { token: /=([a-f0-9]+)$/.exec(l1)[1], password: 'pass-from-old' } })).status, 400);
  assert.equal((await call(null, '/api/reset', { method: 'POST', body: { token: /=([a-f0-9]+)$/.exec(l2)[1], password: 'pass-from-new' } })).status, 200);
});

test('admins can add another admin, who sets their own password; nobody can remove themselves', async () => {
  const admin = await login('admin@uplus.test', 'admin123');
  const r = await call(admin, '/api/admin/admins', { method: 'POST', body: { name: 'Ms Lu', email: 'lu@ex.com' } }); assert.equal(r.status, 200);
  const token = /#reset=([a-f0-9]+)$/.exec(r.json.link)[1];
  assert.equal((await call(null, '/api/reset', { method: 'POST', body: { token, password: 'only9char' } })).status, 400, 'admins need 10+ characters');
  assert.equal((await call(null, '/api/reset', { method: 'POST', body: { token, password: 'ten-plus-chars' } })).status, 200);
  const lu = await login('lu@ex.com', 'ten-plus-chars'); assert.ok(lu);
  assert.equal((await call(lu, '/api/admin/families')).status, 200);
  const list = (await call(lu, '/api/admin/admins')).json; assert.equal(list.admins.length, 2);
  assert.equal((await call(lu, `/api/admin/admins/${list.me}/delete`, { method: 'POST', body: {} })).status, 400);
  assert.equal((await call(admin, `/api/admin/admins/${list.me}/delete`, { method: 'POST', body: {} })).status, 200);
  assert.equal((await call(lu, '/api/me')).status, 401);
});

test('parents can rename and remove a child, and delete their whole account', async () => {
  await signup('kids@ex.com'); const p = await login('kids@ex.com', 'password-1');
  const id = (await call(p, '/api/children', { method: 'POST', body: { name: 'Leo', year: 'Year 5' } })).json.id;
  const other = await (async () => { await signup('other@ex.com'); return login('other@ex.com', 'password-1'); })();
  assert.equal((await call(other, '/api/children/' + id, { method: 'PATCH', body: { name: 'Hacked' } })).status, 404, 'cannot touch another family');
  assert.equal((await call(p, '/api/children/' + id, { method: 'PATCH', body: { name: 'Leon', year: 'Year 6' } })).status, 200);
  assert.deepEqual((await call(p, '/api/me')).json.children.map(c => [c.name, c.year]), [['Leon', 'Year 6']]);
  assert.equal((await call(p, '/api/children/' + id, { method: 'DELETE' })).status, 200);
  assert.equal((await call(p, '/api/me')).json.children.length, 0);
  assert.equal((await call(p, '/api/account/delete', { method: 'POST', body: { password: 'wrong' } })).status, 400);
  assert.equal((await call(p, '/api/account/delete', { method: 'POST', body: { password: 'password-1' } })).status, 200);
  assert.equal(await login('kids@ex.com', 'password-1'), null);
  const admin = await login('admin@uplus.test', 'admin123');
  assert.ok(!(await call(admin, '/api/admin/families')).json.families.some(f => f.email === 'kids@ex.com'));
});

test('families list reports the last practice date for filtering', async () => {
  const admin = await login('admin@uplus.test', 'admin123');
  const demo = (await call(admin, '/api/admin/families')).json.families.find(f => f.email === 'parent@uplus.test');
  assert.match(demo.last, /^\d{4}-\d{2}-\d{2}$/); assert.equal(demo.trial, false);
});

test('admins can download a backup; parents cannot', async () => {
  const admin = await login('admin@uplus.test', 'admin123'), parent = await login('parent@uplus.test', 'parent123');
  assert.equal((await call(parent, '/api/admin/backup')).status, 403);
  const r = await fetch(base + '/api/admin/backup', { headers: { cookie: admin } }); assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition'), /attachment; filename="uplus-ascend-backup-/);
  const buf = Buffer.from(await r.arrayBuffer()); assert.equal(buf.subarray(0, 15).toString(), 'SQLite format 3');
});

test('security headers on pages and API; personal data is not cached', async () => {
  for (const p of ['/', '/api/config', '/privacy.html']) { const r = await fetch(base + p);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff'); assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.match(r.headers.get('content-security-policy'), /default-src 'self'/); }
  assert.equal((await fetch(base + '/api/config')).headers.get('cache-control'), 'no-store');
});

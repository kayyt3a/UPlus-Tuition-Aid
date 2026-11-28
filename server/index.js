const http = require('http'), fs = require('fs'), path = require('path');
// Values pasted into hosting dashboards often carry a stray space or newline; strip them so passwords, codes and keys still work.
for (const k of ['ADMIN_EMAIL', 'ADMIN_PASSWORD', 'SIGNUP_CODE', 'ANTHROPIC_API_KEY', 'NODE_ENV', 'DB_FILE', 'BACKUP_DIR', 'PUBLIC_URL', 'IMAGE_DIR']) if (process.env[k] != null) process.env[k] = process.env[k].trim();
const db = require('./db'), auth = require('./auth'), mark = require('./mark'), stats = require('./stats'), mistakes = require('./mistakes'), summary = require('./summary');
const BASE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'questions.json'), 'utf8'));
try { db.exec('ALTER TABLE questions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0'); } catch {}
db.exec('CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)');
try { db.exec('ALTER TABLE users ADD COLUMN consent_at TEXT'); } catch {} // when the parent agreed to the privacy notice
try { db.exec("ALTER TABLE users ADD COLUMN lang TEXT NOT NULL DEFAULT 'en'"); } catch {} // the family's language, for weekly summaries
try { db.exec('ALTER TABLE attempts ADD COLUMN given TEXT'); } catch {} // the typed or chosen answer (never images), so a wrong answer key can be corrected for everyone
db.exec(`CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY, qid TEXT NOT NULL, child_id INTEGER REFERENCES children(id) ON DELETE SET NULL, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  attempt_id INTEGER, given TEXT, reason TEXT NOT NULL, note TEXT, status TEXT NOT NULL DEFAULT 'open', created INTEGER NOT NULL, resolved INTEGER);
  CREATE INDEX IF NOT EXISTS ix_reports_status ON reports(status);`);
const imports = require('./imports');
imports.ensureSchema(db); imports.migrateDrafts(db); // questions still waiting in the old approval queue go live once, as an "Earlier import"
if (!db.prepare("SELECT v FROM meta WHERE k='seeded'").get()) { // one-off: load the sample questions so the app is not empty on first run
  const ins = db.prepare('INSERT OR IGNORE INTO questions(id,data) VALUES(?,?)'); BASE.questions.forEach(q => ins.run(q.id, JSON.stringify(q)));
  db.prepare("INSERT INTO meta VALUES('seeded','1')").run(); }
let DATA, QMAP, LIVE = new Set();
function loadQuestions() {
  const rows = db.prepare('SELECT data, archived FROM questions').all().map(r => ({ q: JSON.parse(r.data), arch: r.archived }));
  const active = rows.filter(r => !r.arch && !(r.q.imp && (r.q.imp.needsFix || r.q.imp.disputed))).map(r => r.q); // incomplete or disputed imports stay hidden until the admin deals with them
  DATA = { yearGroups: [...new Set([...BASE.yearGroups, ...active.map(q => q.year)])].sort(), questions: active };
  QMAP = Object.fromEntries(rows.map(r => [r.q.id, r.q])); // includes removed questions so old results still map to a topic
  LIVE = new Set(active.map(q => q.id));
}
loadQuestions();
const uniq = k => [...new Set(DATA.questions.map(q => q[k]))].sort();
const crypto = require('crypto');
const extract = require('./extract');
const rawBody = (req, max) => new Promise((ok, no) => { const ch = []; let n = 0; req.on('data', c => { n += c.length; if (n > max) { no(new Error('File too large')); req.destroy(); } else ch.push(c); }); req.on('end', () => ok(Buffer.concat(ch))); req.on('error', no); });
const PROD = process.env.NODE_ENV === 'production', SECURE = PROD || process.env.COOKIE_SECURE === '1';
if (PROD && (!process.env.SIGNUP_CODE || !process.env.ADMIN_EMAIL || !process.env.ADMIN_PASSWORD)) { console.error('Refusing to start in production: set SIGNUP_CODE, ADMIN_EMAIL and ADMIN_PASSWORD.'); process.exit(1); }
const SIGNUP_CODE = process.env.SIGNUP_CODE || 'UPLUS';
const zlib = require('zlib');
// Small in-memory rate limiter (per process; fine for a single instance).
const hits = new Map();
function limited(key, max, windowMs) { if (process.env.RATE_LIMIT === 'off') return false; const now = Date.now(); let h = hits.get(key); if (!h || h.reset < now) { h = { n: 0, reset: now + windowMs }; hits.set(key, h); } return ++h.n > max; }
setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (h.reset < now) hits.delete(k); }, 60000).unref();
const clientIp = req => process.env.TRUST_PROXY ? String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() || req.socket.remoteAddress : req.socket.remoteAddress; // behind one proxy, the last entry is the one the proxy added
const cookieFlags = (maxAge) => `HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${SECURE ? '; Secure' : ''}`;
const TOO_MANY = 'Too many attempts. Please wait a few minutes and try again.';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Base address for links the admin sends to parents (password resets). Set PUBLIC_URL once a custom domain is in use.
const origin = req => process.env.PUBLIC_URL ? process.env.PUBLIC_URL.replace(/\/$/, '')
  : `${process.env.TRUST_PROXY && req.headers['x-forwarded-proto'] ? String(req.headers['x-forwarded-proto']).split(',')[0].trim() : (SECURE ? 'https' : 'http')}://${req.headers.host}`;
const resetLink = (req, userId) => `${origin(req)}/#reset=${auth.createReset(userId)}`;
const PUB = path.join(__dirname, '..', 'public');
// Question pictures live next to the database (on the persistent disk in production).
const IMAGE_DIR = process.env.IMAGE_DIR || path.join(path.dirname(process.env.DB_FILE || path.join(__dirname, '..', 'uplus.db')), 'images');
const IMG_RE = /^[a-f0-9]{32}\.(png|jpg|webp)$/;
const imgType = buf => buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG' ? 'png' : buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff ? 'jpg'
  : buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP' ? 'webp' : null; // check the file itself, not just its claimed type
const imgFile = name => IMG_RE.test(name || '') && fs.existsSync(path.join(IMAGE_DIR, name)) ? name : undefined;
const imgData = name => { const f = imgFile(name); return f ? { media_type: { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }[f.split('.').pop()], data: fs.readFileSync(path.join(IMAGE_DIR, f)).toString('base64') } : null; };
const today = () => new Date().toISOString().slice(0, 10);
const strip = ({ answer, explain, imp, ...q }) => q;

function seed() {
  if (db.prepare('SELECT COUNT(*) c FROM users').get().c) return;
  if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) { // real deployment: create only the admin you specify, no demo data
    if (process.env.ADMIN_PASSWORD.length < 10) { console.error('ADMIN_PASSWORD must be at least 10 characters.'); process.exit(1); }
    auth.createUserSync(process.env.ADMIN_EMAIL, 'UPlus Admin', process.env.ADMIN_PASSWORD, 'admin'); console.log('Created admin account for ' + process.env.ADMIN_EMAIL); return; }
  auth.createUserSync('admin@uplus.test', 'UPlus Admin', 'admin123', 'admin');
  const pid = auth.createUserSync('parent@uplus.test', 'Demo Parent', 'parent123', 'parent', new Date(Date.now() + 28 * 864e5).toISOString().slice(0, 10));
  const cid = db.prepare('INSERT INTO children(user_id,name,year) VALUES(?,?,?)').run(pid, 'Mia', 'Year 5').lastInsertRowid;
  const qs = DATA.questions.filter(q => q.year === 'Year 5' || q.year === 'Year 4');
  const ins = db.prepare('INSERT INTO attempts(child_id,qid,correct,ms,mode,day,ts) VALUES(?,?,?,?,?,?,?)');
  for (let d = 9; d >= 0; d--) { if (d === 4 || d === 5) continue; const ts = Date.now() - d * 864e5;
    for (let k = 0; k < 6 + (d % 5) * 3; k++) { const q = qs[(k + d) % qs.length]; ins.run(cid, q.id, Math.random() < 0.55 + (9 - d) * 0.03 ? 1 : 0, 6000 + Math.random() * 25000 | 0, 'practice', new Date(ts).toISOString().slice(0, 10), ts + k); } }
  console.log('Seeded demo data: admin@uplus.test/admin123, parent@uplus.test/parent123');
}
seed();
const DEMO = !!db.prepare("SELECT 1 FROM users WHERE email='parent@uplus.test'").get(); // shows the demo-login hint only on demo databases

const json = (res, code, obj, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }); res.end(JSON.stringify(obj)); };
const body = (req, max = 1e5) => new Promise(r => { let b = ''; req.on('data', c => { b += c; if (b.length > max) req.destroy(); }); req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r({}); } }); req.on('close', () => r({})); });
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };

const weeklyFor = (c, lang, req) => summary.weekly(db, c, QMAP, { lang, link: origin(req) + '/', mistakes: mistakes.deck(db, c.id, id => LIVE.has(id)).length });
function childFor(user, id) {
  const c = db.prepare('SELECT * FROM children WHERE id=?').get(id);
  return c && (c.user_id === user.id || user.role === 'admin') ? c : null;
}
function pickQuestions(child, { year, subject, topic, n }) {
  let pool = DATA.questions.filter(q => (!year || q.year === year) && (!subject || q.subject === subject) && (!topic || q.topic === topic));
  const hist = {}; db.prepare('SELECT qid, SUM(correct) r, COUNT(*)-SUM(correct) w FROM attempts WHERE child_id=? GROUP BY qid').all(child.id).forEach(h => hist[h.qid] = h);
  const w = q => { const h = hist[q.id]; if (!h) return 3; return h.w / (h.r + h.w) > .5 ? 4 : h.r - h.w >= 2 ? .5 : 1.5; };
  return pool.map(q => ({ q, k: Math.random() ** (1 / w(q)) })).sort((a, b) => b.k - a.k).slice(0, n).map(x => x.q);
}

async function api(req, res, url) {
  const p = url.pathname, m = req.method, user = auth.userFromCookie(req.headers.cookie);
  const b = (m === 'POST' || m === 'PATCH') && p !== '/api/admin/import' && p !== '/api/admin/images' ? await body(req, p === '/api/answer' ? 7e6 : 1e5) : {};
  if (p === '/api/config') return json(res, 200, { demo: DEMO });
  if (p === '/api/signup' && m === 'POST') {
    if (limited('su:' + clientIp(req), 15, 3600e3)) return json(res, 429, { error: TOO_MANY });
    if (String(b.code || '').trim().toUpperCase() !== SIGNUP_CODE.toUpperCase()) return json(res, 403, { error: 'Invalid family code. Ask UPlus for your code.' });
    if (!EMAIL_RE.test(String(b.email || '').trim()) || (b.password || '').length < 8 || !(b.name || '').trim()) return json(res, 400, { error: 'Enter your name, a valid email and a password of 8+ characters.' });
    if (b.consent !== true) return json(res, 400, { error: 'Please agree to the privacy notice to continue.' });
    try { const id = await auth.createUser(b.email, b.name, b.password); db.prepare("UPDATE users SET consent_at=datetime('now') WHERE id=?").run(id); return json(res, 200, { ok: 1 }, { 'set-cookie': `sid=${auth.newSession(id)}; ${cookieFlags(2592000)}` }); }
    catch { return json(res, 409, { error: 'That email already has an account.' }); }
  }
  if (p === '/api/login' && m === 'POST') {
    const ip = clientIp(req);
    if (limited('lg:' + ip, 60, 600e3) || limited('lge:' + String(b.email || '').toLowerCase().slice(0, 80), 10, 600e3)) return json(res, 429, { error: TOO_MANY });
    const u = await auth.checkLogin(b.email, b.password || '');
    return u ? json(res, 200, { ok: 1 }, { 'set-cookie': `sid=${auth.newSession(u.id)}; ${cookieFlags(2592000)}` }) : json(res, 401, { error: 'Wrong email or password.' });
  }
  if (p === '/api/reset' && m === 'POST') {
    if (limited('rs:' + clientIp(req), 20, 3600e3)) return json(res, 429, { error: TOO_MANY });
    if (String(b.password || '').length < 8) return json(res, 400, { error: 'Use a password of 8+ characters.' });
    const bad = () => json(res, 400, { error: 'This link is invalid or has expired. Ask UPlus for a new one.' });
    const uid = auth.peekReset(String(b.token || '')); if (!uid) return bad();
    const u = db.prepare('SELECT role FROM users WHERE id=?').get(uid);
    if (u && u.role === 'admin' && String(b.password).length < 10) return json(res, 400, { error: 'Admin passwords need 10+ characters.' }); // link stays usable
    if (auth.useReset(String(b.token)) !== uid) return bad(); // consume only once the new password is acceptable
    await auth.setPassword(uid, String(b.password)); auth.endSessions(uid); return json(res, 200, { ok: 1 });
  }
  if (p === '/api/logout') { auth.endSession(req.headers.cookie); return json(res, 200, { ok: 1 }, { 'set-cookie': `sid=; ${cookieFlags(0)}` }); }
  if (!user) return json(res, 401, { error: 'Please log in.' });

  if (p === '/api/me') {
    const children = db.prepare(user.role === 'admin' ? 'SELECT * FROM children WHERE 0' : 'SELECT id,name,year FROM children WHERE user_id=?').all(...(user.role === 'admin' ? [] : [user.id]));
    const cat = {}; DATA.questions.forEach(q => { const y = cat[q.year] ||= {}; (y[q.subject] ||= new Set()).add(q.topic); });
    Object.values(cat).forEach(y => Object.keys(y).forEach(s => y[s] = [...y[s]]));
    const openReports = user.role === 'admin' ? db.prepare("SELECT COUNT(*) n FROM reports WHERE status='open'").get().n : 0;
    return json(res, 200, { user: { id: user.id, name: user.name, email: user.email, role: user.role, lang: user.lang, paidUntil: user.paid_until, paid: !!auth.isPaid(user) }, children, years: DATA.yearGroups, catalog: cat, openReports });
  }
  if (p === '/api/account/password' && m === 'POST') {
    if (limited('pw:' + user.id, 10, 600e3)) return json(res, 429, { error: TOO_MANY });
    if (!(await auth.verifyPassword(user, b.current))) return json(res, 400, { error: 'Your current password is not correct.' });
    const min = user.role === 'admin' ? 10 : 8; if (String(b.next || '').length < min) return json(res, 400, { error: user.role === 'admin' ? 'Admin passwords need 10+ characters.' : 'Use a password of 8+ characters.' });
    await auth.setPassword(user.id, String(b.next)); auth.endSessions(user.id, auth.sessionToken(req.headers.cookie)); return json(res, 200, { ok: 1 }); // signs out other devices
  }
  if (p === '/api/account' && m === 'PATCH') {
    if (b.lang === 'en' || b.lang === 'zh') db.prepare('UPDATE users SET lang=? WHERE id=?').run(b.lang, user.id);
    if (b.name !== undefined) { const name = String(b.name || '').trim().slice(0, 60); if (!name) return json(res, 400, { error: 'Enter your name.' }); db.prepare('UPDATE users SET name=? WHERE id=?').run(name, user.id); }
    return json(res, 200, { ok: 1 }); }
  if (p === '/api/account/delete' && m === 'POST') {
    if (user.role !== 'parent') return json(res, 400, { error: 'Admin accounts are removed by another admin.' });
    if (limited('pw:' + user.id, 10, 600e3)) return json(res, 429, { error: TOO_MANY });
    if (!(await auth.verifyPassword(user, b.password))) return json(res, 400, { error: 'Your current password is not correct.' });
    db.prepare('DELETE FROM users WHERE id=?').run(user.id); // children, results, sessions and reset links go with it
    return json(res, 200, { ok: 1 }, { 'set-cookie': `sid=; ${cookieFlags(0)}` });
  }
  if (p === '/api/children' && m === 'POST') {
    if (!(b.name || '').trim() || !DATA.yearGroups.includes(b.year)) return json(res, 400, { error: 'Enter a name and year group.' });
    const id = db.prepare('INSERT INTO children(user_id,name,year) VALUES(?,?,?)').run(user.id, b.name.trim().slice(0, 40), b.year).lastInsertRowid;
    return json(res, 200, { id });
  }
  const cm = /^\/api\/children\/(\d+)(?:\/(stats|summary))?$/.exec(p);
  if (cm) {
    const c = childFor(user, +cm[1]); if (!c) return json(res, 404, { error: 'Not found' });
    if (cm[2] === 'summary') return json(res, 200, weeklyFor(c, url.searchParams.get('lang') === 'zh' ? 'zh' : 'en', req));
    if (m === 'PATCH') { if (DATA.yearGroups.includes(b.year)) db.prepare('UPDATE children SET year=? WHERE id=?').run(b.year, c.id);
      const name = String(b.name || '').trim().slice(0, 40); if (name) db.prepare('UPDATE children SET name=? WHERE id=?').run(name, c.id); return json(res, 200, { ok: 1 }); }
    if (m === 'DELETE') { db.prepare('DELETE FROM children WHERE id=?').run(c.id); return json(res, 200, { ok: 1 }); } // results and mock tests go with it
    return json(res, 200, { child: { id: c.id, name: c.name, year: c.year }, stats: { ...stats(c.id, QMAP), mistakes: mistakes.deck(db, c.id, id => LIVE.has(id)).length } });
  }

  if (p === '/api/reports' && m === 'POST') {
    const c = childFor(user, b.childId), q = QMAP[b.qid]; if (!c || !q) return json(res, 404, { error: 'Not found' });
    if (limited('rp:' + user.id, 30, 864e5)) return json(res, 429, { error: TOO_MANY });
    const reason = ['marked', 'question', 'other'].includes(b.reason) ? b.reason : 'other';
    const at = b.attemptId ? db.prepare('SELECT id, given FROM attempts WHERE id=? AND child_id=? AND qid=?').get(+b.attemptId, c.id, q.id) : null;
    if (at && db.prepare("SELECT 1 FROM reports WHERE attempt_id=? AND status='open'").get(at.id)) return json(res, 200, { ok: 1 }); // already reported
    db.prepare('INSERT INTO reports(qid,child_id,user_id,attempt_id,given,reason,note,created) VALUES(?,?,?,?,?,?,?,?)').run(q.id, c.id, user.id, at ? at.id : null, at ? at.given : null, reason, String(b.note || '').trim().slice(0, 500), Date.now());
    return json(res, 200, { ok: 1 });
  }

  if (p.startsWith('/api/admin/')) {
    if (user.role !== 'admin') return json(res, 403, { error: 'Admins only' });
    if (p === '/api/admin/families') {
      const weekAgo = new Date(Date.now() - 6 * 864e5).toISOString().slice(0, 10), agg = {};
      db.prepare('SELECT child_id, COUNT(*) n, SUM(day >= ?) w, MAX(day) last FROM attempts GROUP BY child_id').all(weekAgo).forEach(r => agg[r.child_id] = r);
      const kids = {}; db.prepare('SELECT id,user_id,name,year FROM children').all().forEach(c => (kids[c.user_id] ||= []).push({ id: c.id, name: c.name, year: c.year, total: (agg[c.id] || {}).n || 0, week: (agg[c.id] || {}).w || 0, last: (agg[c.id] || {}).last || null }));
      const fams = db.prepare("SELECT id,name,email,paid_until,created FROM users WHERE role='parent' ORDER BY created DESC").all().map(f => { const ch = kids[f.id] || [];
        return { ...f, paid: !!auth.isPaid({ ...f, role: 'parent' }), trial: !f.paid_until || f.paid_until < today(), last: ch.map(c => c.last).filter(Boolean).sort().pop() || null, children: ch }; });
      return json(res, 200, { families: fams, signupCode: SIGNUP_CODE });
    }
    if (p === '/api/admin/reports' && m === 'GET') {
      const rows = db.prepare(`SELECT r.*, c.name child, u.name family FROM reports r LEFT JOIN children c ON c.id=r.child_id LEFT JOIN users u ON u.id=r.user_id WHERE r.status='open' ORDER BY r.created`).all();
      return json(res, 200, { reports: rows.map(r => { const q = QMAP[r.qid];
        const same = r.given == null ? 0 : db.prepare('SELECT given FROM attempts WHERE qid=? AND correct=0 AND given IS NOT NULL').all(r.qid).filter(a => mark.normalize(a.given) === mark.normalize(r.given)).length;
        return { id: r.id, qid: r.qid, question: q || null, given: r.given, reason: r.reason, note: r.note, created: r.created, child: r.child, family: r.family, same }; }), years: DATA.yearGroups, subjects: uniq('subject'), topics: uniq('topic') });
    }
    const rpm = /^\/api\/admin\/reports\/(\d+)\/(accept|resolve|dismiss)$/.exec(p);
    if (rpm && m === 'POST') {
      const r = db.prepare("SELECT * FROM reports WHERE id=? AND status='open'").get(+rpm[1]); if (!r) return json(res, 404, { error: 'Not found' });
      let flipped = 0;
      if (rpm[2] === 'accept') { // the child's answer was right: accept it for everyone who gave it, and fix their results
        const q = QMAP[r.qid]; if (!q) return json(res, 404, { error: 'Not found' });
        if (r.given != null && q.type !== 'written') {
          const g = String(r.given).trim(), up = { ...q };
          if (q.type === 'mc') { if (!(q.options || []).includes(g)) return json(res, 400, { error: 'That answer is not one of the options.' }); up.answer = [g, ...q.answer.filter(a => a !== g)]; }
          else if (!q.answer.some(a => mark.normalize(a) === mark.normalize(g))) up.answer = [...q.answer, g];
          db.prepare('UPDATE questions SET data=? WHERE id=?').run(JSON.stringify(up), q.id); loadQuestions();
          const fix = db.prepare('UPDATE attempts SET correct=1 WHERE id=?');
          db.prepare('SELECT id, given FROM attempts WHERE qid=? AND correct=0 AND given IS NOT NULL').all(q.id).forEach(a => { if (mark.normalize(a.given) === mark.normalize(g)) { fix.run(a.id); flipped++; } });
        } else if (r.attempt_id) flipped = db.prepare('UPDATE attempts SET correct=1 WHERE id=? AND correct=0').run(r.attempt_id).changes; // handwriting: fix just this result
      }
      db.prepare('UPDATE reports SET status=?, resolved=? WHERE id=?').run(rpm[2] === 'dismiss' ? 'dismissed' : 'fixed', Date.now(), r.id);
      return json(res, 200, { ok: 1, flipped });
    }
    if (p === '/api/admin/summaries' && m === 'GET') { // families with access, each in their own language unless the admin picks one
      const force = ['en', 'zh'].includes(url.searchParams.get('lang')) ? url.searchParams.get('lang') : null;
      const fams = db.prepare("SELECT id,name,email,lang,paid_until,created FROM users WHERE role='parent' ORDER BY name COLLATE NOCASE").all().filter(f => auth.isPaid({ ...f, role: 'parent' }));
      return json(res, 200, { families: fams.map(f => { const lang = force || f.lang || 'en';
        return { id: f.id, name: f.name, email: f.email, lang, children: db.prepare('SELECT * FROM children WHERE user_id=? ORDER BY id').all(f.id).map(c => ({ id: c.id, name: c.name, ...weeklyFor(c, lang, req) })) }; }).filter(f => f.children.length) });
    }
    if (p === '/api/admin/images' && m === 'POST') {
      let buf; try { buf = await rawBody(req, 5 * 1024 * 1024); } catch { return json(res, 413, { error: 'That picture is too large (max 5 MB).' }); }
      const ext = imgType(buf); if (!ext) return json(res, 400, { error: 'Use a PNG, JPEG or WebP picture.' });
      const name = crypto.randomBytes(16).toString('hex') + '.' + ext; fs.mkdirSync(IMAGE_DIR, { recursive: true }); fs.writeFileSync(path.join(IMAGE_DIR, name), buf);
      return json(res, 200, { name });
    }
    if (p === '/api/admin/reset-link' && m === 'POST') { const u = db.prepare('SELECT id FROM users WHERE id=?').get(b.userId); if (!u) return json(res, 404, { error: 'Not found' });
      return json(res, 200, { link: resetLink(req, u.id), hours: 48 }); }
    const fd = /^\/api\/admin\/families\/(\d+)\/delete$/.exec(p);
    if (fd && m === 'POST') { const r = db.prepare("DELETE FROM users WHERE id=? AND role='parent'").run(+fd[1]); return r.changes ? json(res, 200, { ok: 1 }) : json(res, 404, { error: 'Not found' }); }
    if (p === '/api/admin/admins' && m === 'GET') return json(res, 200, { admins: db.prepare("SELECT id,name,email,created FROM users WHERE role='admin' ORDER BY id").all(), me: user.id });
    if (p === '/api/admin/admins' && m === 'POST') {
      const email = String(b.email || '').trim().toLowerCase(), name = String(b.name || '').trim().slice(0, 60);
      if (!name || !EMAIL_RE.test(email)) return json(res, 400, { error: 'Enter a name and a valid email.' });
      if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) return json(res, 409, { error: 'That email already has an account.' });
      const id = await auth.createUser(email, name, crypto.randomBytes(24).toString('hex'), 'admin'); // they choose their own password through the link
      return json(res, 200, { id, link: resetLink(req, id), hours: 48 });
    }
    const ad = /^\/api\/admin\/admins\/(\d+)\/delete$/.exec(p);
    if (ad && m === 'POST') { const id = +ad[1];
      if (id === user.id) return json(res, 400, { error: 'You cannot remove your own admin account.' });
      if (!db.prepare("SELECT 1 FROM users WHERE id=? AND role='admin'").get(id)) return json(res, 404, { error: 'Not found' });
      db.prepare('DELETE FROM users WHERE id=?').run(id); return json(res, 200, { ok: 1 }); }
    if (p === '/api/admin/backup' && m === 'GET') {
      const f = path.join(require('os').tmpdir(), `uplus-dl-${crypto.randomBytes(6).toString('hex')}.db`);
      db.exec(`VACUUM INTO '${f.replace(/'/g, "''")}'`);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'content-disposition': `attachment; filename="uplus-ascend-backup-${today()}.db"`, 'content-length': fs.statSync(f).size });
      const st = fs.createReadStream(f); st.pipe(res); const done = () => fs.rm(f, { force: true }, () => {}); st.on('close', done); res.on('close', done); return;
    }
    if (p === '/api/admin/paid' && m === 'POST') {
      const u = db.prepare('SELECT * FROM users WHERE id=?').get(b.userId); if (!u) return json(res, 404, { error: 'No such family' });
      let until = b.until; if (b.addWeeks) { const base = u.paid_until && u.paid_until > today() ? new Date(u.paid_until) : new Date(); until = new Date(base.getTime() + b.addWeeks * 7 * 864e5).toISOString().slice(0, 10); }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(until || '')) return json(res, 400, { error: 'Bad date' });
      db.prepare('UPDATE users SET paid_until=? WHERE id=?').run(until, u.id); return json(res, 200, { paidUntil: until });
    }
    if (p === '/api/admin/import' && m === 'POST') {
      const mime = (req.headers['content-type'] || '').split(';')[0], g = k => (url.searchParams.get(k) || '').trim(), year = g('year'), subject = g('subject');
      if (!/^(application\/pdf|image\/(png|jpeg|webp|gif))$/.test(mime)) return json(res, 400, { error: 'Upload a PDF or a PNG/JPEG image.' });
      if (!year) return json(res, 400, { error: 'Choose a year group first.' });
      let buf; try { buf = await rawBody(req, 30 * 1024 * 1024); } catch (e) { return json(res, 413, { error: 'File too large (max 30 MB). Split the booklet into smaller parts.' }); }
      let items; try { items = await extract.extract({ buffer: buf, mime, year, subject }); } catch (e) { return json(res, 502, { error: e.message }); }
      if (!items.length) return json(res, 400, { error: 'No questions were found in this file.' });
      await extract.verify(items); // F1: second, independent check of answers Claude wrote itself
      const r = imports.saveImport(db, { name: g('name') || 'Booklet', year, subject, items }); loadQuestions(); return json(res, 200, r);
    }
    if (p === '/api/admin/imports' && m === 'GET') return json(res, 200, { imports: imports.listImports(db), years: DATA.yearGroups });
    const im = /^\/api\/admin\/imports\/([\w-]+)$/.exec(p);
    if (im && m === 'PATCH') { const year = String(b.year || '').trim().slice(0, 30); if (!year) return json(res, 400, { error: 'Choose a year group first.' });
      const n = imports.setYear(db, im[1], year); if (n === null) return json(res, 404, { error: 'Not found' }); loadQuestions(); return json(res, 200, { moved: n }); }
    if (im && m === 'DELETE') { const n = imports.removeImport(db, im[1]); if (n === null) return json(res, 404, { error: 'Not found' }); loadQuestions(); return json(res, 200, { removed: n }); }
    if (im && m === 'GET') { const r = imports.getImport(db, im[1]); if (!r) return json(res, 404, { error: 'Not found' });
      return json(res, 200, { ...r, years: DATA.yearGroups, subjects: uniq('subject'), topics: uniq('topic') }); }
    const ck = /^\/api\/admin\/questions\/([\w-]+)\/checked$/.exec(p);
    if (ck && m === 'POST') { if (!imports.markChecked(db, ck[1])) return json(res, 404, { error: 'Not found' }); loadQuestions(); return json(res, 200, { ok: 1 }); }
    const us = /^\/api\/admin\/questions\/([\w-]+)\/use-second$/.exec(p);
    if (us && m === 'POST') { if (!imports.useSecond(db, us[1])) return json(res, 404, { error: 'Not found' }); loadQuestions(); return json(res, 200, { ok: 1 }); }
    const valid = imports.isComplete;
    const normQ = x => ({ year: String(x.year || '').trim().slice(0, 30), subject: String(x.subject || '').trim().slice(0, 40), topic: String(x.topic || '').trim().slice(0, 60),
      type: ['mc', 'short', 'written'].includes(x.type) ? x.type : 'short', q: String(x.q || '').trim().slice(0, 4000),
      options: (Array.isArray(x.options) ? x.options : []).map(o => String(o).trim()).filter(Boolean).slice(0, 8),
      answer: (Array.isArray(x.answer) ? x.answer : []).map(a => String(a).trim()).filter(Boolean), explain: String(x.explain || '').trim().slice(0, 1000), img: imgFile(x.img) });
    const qErr = x => !(x.year && x.subject && x.topic) ? 'Year group, subject and topic are required.' : !valid(x) ? (x.type === 'mc' ? 'Multiple choice needs 2+ options and the answer must match one option exactly.' : 'Add a question and an answer first.') : null;
    const store = (id, x) => { if (x.type !== 'mc') delete x.options; db.prepare('INSERT OR REPLACE INTO questions(id,data,archived) VALUES(?,?,0)').run(id, JSON.stringify(imports.mergeEdit(QMAP[id], { id, ...x }))); loadQuestions(); };
    if (p === '/api/admin/questions' && m === 'GET') {
      const f = k => (url.searchParams.get(k) || '').trim(), term = f('q').toLowerCase();
      let list = DATA.questions.filter(q => (!f('year') || q.year === f('year')) && (!f('subject') || q.subject === f('subject')) && (!term || (q.q + ' ' + q.topic).toLowerCase().includes(term)));
      list.sort((a, b) => (a.year + a.subject + a.topic).localeCompare(b.year + b.subject + b.topic));
      return json(res, 200, { total: list.length, questions: list.slice(0, 100), years: DATA.yearGroups, subjects: uniq('subject'), topics: uniq('topic'), samples: DATA.questions.filter(q => BASE.questions.some(x => x.id === q.id)).length });
    }
    if (p === '/api/admin/questions' && m === 'POST') { const x = normQ(b), e = qErr(x); if (e) return json(res, 400, { error: e }); const id = 'man-' + crypto.randomBytes(5).toString('hex'); store(id, x); return json(res, 200, { id }); }
    if (p === '/api/admin/questions/remove-samples' && m === 'POST') { const a = db.prepare('UPDATE questions SET archived=1 WHERE id=?'); BASE.questions.forEach(q => a.run(q.id)); loadQuestions(); return json(res, 200, { ok: 1 }); }
    const qm = /^\/api\/admin\/questions\/([\w-]+)$/.exec(p);
    if (qm) {
      if (!QMAP[qm[1]]) return json(res, 404, { error: 'Not found' });
      if (m === 'DELETE') { db.prepare('UPDATE questions SET archived=1 WHERE id=?').run(qm[1]); loadQuestions(); return json(res, 200, { ok: 1 }); }
      if (m === 'PATCH') { const x = normQ(b), e = qErr(x); if (e) return json(res, 400, { error: e }); store(qm[1], x); return json(res, 200, { ok: 1 }); }
    }
    return json(res, 404, { error: 'Not found' });
  }

  // Practice endpoints require a paid/trial family
  if (!auth.isPaid(user)) return json(res, 402, { error: 'Your free trial or subscription has ended. Please contact UPlus to renew.' });

  if (p === '/api/questions' && m === 'GET') {
    const c = childFor(user, +url.searchParams.get('childId')); if (!c) return json(res, 404, { error: 'Not found' });
    const g = k => url.searchParams.get(k) || '';
    const n = Math.min(+g('n') || 10, 40);
    if (g('mode') === 'mistakes') { // oldest, least-practised mistakes first, any subject or year
      const qs = mistakes.deck(db, c.id, id => LIVE.has(id)).slice(0, n).map(d => QMAP[d.qid]).sort(() => Math.random() - 0.5);
      return json(res, 200, { questions: qs.map(strip) }); }
    const qs = pickQuestions(c, { year: g('year'), subject: g('subject'), topic: g('topic'), n });
    return json(res, 200, { questions: qs.map(strip) });
  }
  if (p === '/api/answer' && m === 'POST') {
    const c = childFor(user, b.childId), q = QMAP[b.qid]; if (!c || !q) return json(res, 404, { error: 'Not found' });
    let correct, feedback = '';
    if (q.type === 'written' || (q.type === 'short' && (b.image || typeof b.selfCorrect === 'boolean'))) { // handwritten short answers are AI-read too
      if (typeof b.selfCorrect === 'boolean') correct = b.selfCorrect;
      else { const img = mark.parseImage(b.image); if (b.image && !img) return json(res, 400, { error: 'That photo could not be used. Try taking it again.' });
        if (!img && !String(b.given || '').trim()) return json(res, 400, { error: 'Add a photo of your working or type your answer.' });
        if (limited('ai:' + c.id, 40, 60e3)) return json(res, 429, { error: 'You are submitting very quickly. Please wait a moment and try again.' });
        let r = null; try { r = await mark.aiMark(q, b.given || '', img, b.lang === 'zh' ? 'zh' : 'en', imgData(q.img)); } catch (e) { if (e.busy) return json(res, 503, { error: 'Server is busy marking other answers. Please try again in a moment.' }); }
        if (!r) return json(res, 200, { needsSelfMark: true, answer: q.answer[0], explain: q.explain });
        if (!r.readable) return json(res, 200, { unreadable: true, feedback: r.feedback || 'I could not read that photo. Please retake it in good light, with the whole page in view.' });
        correct = r.correct; feedback = r.feedback; }
    } else correct = mark.markSimple(q, b.given || '');
    const ts = Date.now();
    const given = b.image || !String(b.given || '').trim() ? null : String(b.given).trim().slice(0, 300);
    const attemptId = db.prepare('INSERT INTO attempts(child_id,qid,correct,ms,mode,mock_id,day,ts,given) VALUES(?,?,?,?,?,?,?,?,?)').run(c.id, q.id, correct ? 1 : 0, Math.min(+b.ms || 0, 600000), b.mode || 'practice', b.mockId || null, today(), ts, given).lastInsertRowid;
    return json(res, 200, { correct, answer: q.answer[0], explain: feedback || q.explain || '', attemptId });
  }
  if (p === '/api/mocks' && m === 'POST') {
    const c = childFor(user, b.childId); if (!c) return json(res, 404, { error: 'Not found' });
    const n = Math.min(+b.n || 15, 40), qs = pickQuestions(c, { year: c.year, n });
    if (!qs.length) return json(res, 400, { error: 'No questions for this year yet.' });
    const limit = Math.round(qs.length * 75); // 75s per question
    const id = db.prepare('INSERT INTO mocks(child_id,year,total,limit_s,started,qids) VALUES(?,?,?,?,?,?)').run(c.id, c.year, qs.length, limit, Date.now(), JSON.stringify(qs.map(q => q.id))).lastInsertRowid;
    return json(res, 200, { mockId: id, limitSecs: limit, questions: qs.map(strip) });
  }
  const fm = /^\/api\/mocks\/(\d+)\/finish$/.exec(p);
  if (fm && m === 'POST') {
    const mk = db.prepare('SELECT * FROM mocks WHERE id=?').get(+fm[1]); if (!mk || !childFor(user, mk.child_id)) return json(res, 404, { error: 'Not found' });
    const score = db.prepare('SELECT COUNT(DISTINCT qid) n FROM attempts WHERE mock_id=? AND correct=1').get(mk.id).n;
    db.prepare('UPDATE mocks SET finished=?, score=? WHERE id=?').run(Date.now(), score, mk.id);
    return json(res, 200, { score, total: mk.total, secs: Math.round((Date.now() - mk.started) / 1000), limitSecs: mk.limit_s });
  }
  return json(res, 404, { error: 'Not found' });
}

const cache = new Map();
function sendStatic(req, res, f) {
  const st = fs.statSync(f); let e = cache.get(f);
  if (!e || e.mtime !== st.mtimeMs) { const raw = fs.readFileSync(f); e = { mtime: st.mtimeMs, raw, etag: '"' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16) + '"', gz: /\.(html|js|css|svg)$/.test(f) ? zlib.gzipSync(raw) : null }; cache.set(f, e); }
  if (req.headers['if-none-match'] === e.etag) { res.writeHead(304, { etag: e.etag }); return res.end(); }
  const gz = e.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', etag: e.etag, 'cache-control': 'no-cache', vary: 'Accept-Encoding', ...(gz ? { 'content-encoding': 'gzip' } : {}) });
  res.end(gz ? e.gz : e.raw);
}
const SEC = { 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  ...(SECURE ? { 'strict-transport-security': 'max-age=31536000' } : {}) };
const server = http.createServer(async (req, res) => {
  for (const k in SEC) res.setHeader(k, SEC[k]);
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/healthz') { db.prepare('SELECT 1').get(); return json(res, 200, { ok: 1 }); }
    const im = /^\/img\/([^/]+)$/.exec(url.pathname);
    if (im) { if (!auth.userFromCookie(req.headers.cookie)) return json(res, 401, { error: 'Please log in.' }); const f = imgFile(im[1]); if (!f) return json(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'content-type': { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }[f.split('.').pop()], 'cache-control': 'private, max-age=31536000, immutable' }); return fs.createReadStream(path.join(IMAGE_DIR, f)).pipe(res); }
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    let f = path.join(PUB, url.pathname === '/' ? 'index.html' : url.pathname);
    if (!f.startsWith(PUB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(PUB, 'index.html');
    sendStatic(req, res, f);
  } catch (e) { console.error(e); if (!res.headersSent) json(res, 500, { error: 'Server error' }); }
});
server.listen(process.env.PORT || 3000, () => console.log('UPlus running on http://localhost:' + (process.env.PORT || 3000)));

// ---- housekeeping: expired sessions, nightly backups, clean shutdown
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(__dirname, '..', 'backups');
function backup() { try { fs.mkdirSync(BACKUP_DIR, { recursive: true }); const f = path.join(BACKUP_DIR, `uplus-${today()}.db`);
  if (!fs.existsSync(f)) db.exec(`VACUUM INTO '${f.replace(/'/g, "''")}'`);
  fs.readdirSync(BACKUP_DIR).filter(x => /^uplus-.*\.db$/.test(x)).sort().slice(0, -7).forEach(x => fs.unlinkSync(path.join(BACKUP_DIR, x))); } catch (e) { console.error('backup failed:', e.message); } }
setInterval(() => { try { auth.purgeSessions(); auth.purgeResets(); } catch {} backup(); }, 6 * 3600e3).unref(); setTimeout(backup, 60e3).unref();
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { server.close(() => { try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {} process.exit(0); }); setTimeout(() => process.exit(0), 8000).unref(); });

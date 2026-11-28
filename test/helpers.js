// Shared helpers: start a throwaway server on an empty database, and call its API.
const { spawn } = require('node:child_process'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
async function startApp(extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uplus-t-')), port = 44000 + Math.floor(Math.random() * 6000), base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'server', 'index.js')], {
    env: { ...process.env, PORT: String(port), DB_FILE: path.join(dir, 't.db'), BACKUP_DIR: path.join(dir, 'b'), NODE_ENV: '', ADMIN_EMAIL: '', ADMIN_PASSWORD: '', RATE_LIMIT: 'off', ANTHROPIC_API_KEY: '', ...extraEnv }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((ok, no) => { proc.stdout.on('data', d => /UPlus running/.test(d) && ok()); proc.on('exit', c => no(new Error('server exited with ' + c))); });
  const call = async (cookie, p, { method = 'GET', body } = {}) => { const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let json = {}; try { json = JSON.parse(text); } catch {} return { status: r.status, json, headers: r.headers, cookie: (r.headers.get('set-cookie') || '').split(';')[0] }; };
  const login = async (email, password) => { const r = await call(null, '/api/login', { method: 'POST', body: { email, password } }); return r.status === 200 ? r.cookie : null; };
  const family = async (email, childName = 'Kid', year = 'Year 5') => { await call(null, '/api/signup', { method: 'POST', body: { name: 'P ' + email, email, password: 'password-1', code: 'UPLUS', consent: true } });
    const cookie = await login(email, 'password-1'); const id = (await call(cookie, '/api/children', { method: 'POST', body: { name: childName, year } })).json.id; return { cookie, child: id }; };
  return { base, dir, call, login, family, stop: () => proc.kill() };
}
module.exports = { startApp };

// Weekly summary (C1): a short message per child, in English or Chinese, ready to paste into WeChat.
const CN = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'];
const SUBJ = { Maths: '数学', English: '英语', Science: '科学', Reading: '阅读', Writing: '写作' };
const yearLabel = (y, zh) => { const m = zh && /^Year (\d{1,2})$/.exec(y || ''); return m && CN[+m[1]] ? CN[+m[1]] + '年级' : y; };
const day = ms => new Date(ms).toISOString().slice(0, 10);
const range = (from, to, zh) => { const f = new Date(from + 'T00:00:00Z'), t = new Date(to + 'T00:00:00Z');
  if (zh) return `${f.getUTCMonth() + 1}月${f.getUTCDate()}日–${t.getUTCMonth() + 1}月${t.getUTCDate()}日`;
  const mon = d => d.toLocaleDateString('en-AU', { month: 'short', timeZone: 'UTC' }); return `${f.getUTCDate()} ${mon(f)} – ${t.getUTCDate()} ${mon(t)}`; };

function weekly(db, child, QMAP, { lang = 'en', link = '', mistakes = 0, now = Date.now() } = {}) {
  const zh = lang === 'zh', to = day(now), from = day(now - 6 * 864e5), prevFrom = day(now - 13 * 864e5), prevTo = day(now - 7 * 864e5);
  const agg = (a, b) => db.prepare('SELECT COUNT(*) n, COALESCE(SUM(correct),0) r, COUNT(DISTINCT day) d FROM attempts WHERE child_id=? AND day BETWEEN ? AND ?').get(child.id, a, b);
  const w = agg(from, to), p = agg(prevFrom, prevTo), pct = x => x.n ? Math.round(x.r / x.n * 100) : null;
  const topics = {}; db.prepare('SELECT qid, COUNT(*) n, SUM(correct) r FROM attempts WHERE child_id=? AND day BETWEEN ? AND ? GROUP BY qid').all(child.id, from, to).forEach(x => { const q = QMAP[x.qid]; if (!q) return;
    const k = q.subject + '|' + q.topic, t = topics[k] ||= { subject: q.subject, topic: q.topic, n: 0, r: 0 }; t.n += x.n; t.r += x.r; });
  const ts = Object.values(topics).map(t => ({ ...t, a: Math.round(t.r / t.n * 100) }));
  const best = ts.filter(t => t.n >= 5).sort((a, b) => b.a - a.a || b.n - a.n)[0], weak = ts.filter(t => t.n >= 3 && t.a < 70).sort((a, b) => a.a - b.a)[0];
  const mock = db.prepare('SELECT score, total FROM mocks WHERE child_id=? AND finished >= ? ORDER BY score * 1.0 / total DESC LIMIT 1').get(child.id, Date.parse(from + 'T00:00:00Z'));
  const subj = s => zh ? (SUBJ[s] || s) : s, name = child.name, yr = yearLabel(child.year, zh);
  const L = [];
  L.push(zh ? `优加进阶 每周学习小结：${name}（${yr}）` : `UPlus Ascend weekly summary: ${name} (${yr})`, range(from, to, zh), '');
  if (!w.n) L.push(zh ? `${name}本周还没有练习。每天10道题、几分钟的练习就能带来很大进步。` : `${name} didn't practise this week. A few short sessions make a big difference: 10 questions a day is a great goal.`);
  else {
    L.push(zh ? `• 本周练习 ${w.n} 题，共 ${w.d} 天${p.n ? `（上周 ${p.n} 题）` : ''}` : `• ${w.n} questions on ${w.d} day${w.d === 1 ? '' : 's'}${p.n ? ` (last week: ${p.n})` : ''}`);
    L.push(zh ? `• 正确率 ${pct(w)}%${p.n ? `（上周 ${pct(p)}%）` : ''}` : `• Accuracy ${pct(w)}%${p.n ? ` (last week: ${pct(p)}%)` : ''}`);
    if (mock) L.push(zh ? `• 模拟测试最高分 ${mock.score}/${mock.total}` : `• Best mock test: ${mock.score}/${mock.total}`);
    if (best) L.push(zh ? `• 表现最好：${subj(best.subject)} · ${best.topic}（${best.a}%）` : `• Strongest: ${best.subject} · ${best.topic} (${best.a}%)`);
    if (weak && (!best || weak.topic !== best.topic)) L.push(zh ? `• 需要加强：${subj(weak.subject)} · ${weak.topic}（${weak.a}%）` : `• To work on: ${weak.subject} · ${weak.topic} (${weak.a}%)`);
  }
  if (mistakes) L.push(zh ? `• 错题本中还有 ${mistakes} 道题待复习` : `• ${mistakes} question${mistakes === 1 ? '' : 's'} waiting in "My mistakes"`);
  if (link) L.push('', zh ? `查看详情：${link}` : `See more: ${link}`);
  return { text: L.join('\n'), week: { questions: w.n, days: w.d, accuracy: pct(w) } };
}
module.exports = { weekly };

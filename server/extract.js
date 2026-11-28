// Extracts questions from a booklet (PDF or images) using Claude. Questions go live straight away; the admin reads over them afterwards.
const PROMPT = `You are digitising a tuition-centre booklet (primary school, selective-school entrance preparation) into a flashcard question bank.
The booklet mixes teaching content with questions. Extract ONLY the questions the student is expected to answer.
Return ONLY a JSON array, in the order the questions appear in the booklet. Each item:
{"subject":"Maths|English|...","topic":"short topic name","type":"mc|short|written","q":"full question text","options":["..."],"answer":["accepted answer 1","accepted answer 2"],"explain":"1-2 sentence explanation suitable for a child","answer_from_booklet":true|false,"has_figure":true|false,"page":number}
Extract: every question in exercises, practice sets, homework, quizzes and test sections.
Never extract:
- Teaching content: explanations, notes, key points, tips, summaries, headings and instructions.
- Worked examples, even when they are written as a question, because the booklet already solves them for the student.
- Answer keys as separate items. Use answer keys only to fill in the answer of the matching question.
- Duplicates: if the same question appears more than once (for example again on a revision page), extract it once.
Rules:
- Copy each question exactly as written in the booklet. Do not reword, simplify or improve it. Only "explain" is written by you.
- type "mc" = multiple choice (options required, answer must exactly equal one option's text); "short" = a single number/word/short phrase answer; "written" = working out or sentences (answer = a model answer).
- If the booklet gives the answer, use it and set answer_from_booklet true. If not, work out the answer yourself and set answer_from_booklet false.
- If a question depends on a diagram, graph, table or picture you cannot fully express in text, describe it in the question text as best you can and set has_figure true.
- Reading passages: copy the passage into each question that needs it, or write "Passage: ..." at the start of q.
- Write fractions as numerator/denominator with no spaces (for example 5/8), mixed numbers as whole number, space, fraction (for example 2 3/4), and never use fraction characters such as ½.
- Do not invent questions.`;

function parseResponse(text, { year, subject }) {
  let arr = null; try { arr = JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1)); } catch {}
  if (!Array.isArray(arr)) throw new Error('Could not read the AI response. Try a smaller file or fewer pages.');
  const seen = new Set();
  return arr.filter(x => x && typeof x.q === 'string' && x.q.trim()).map(x => ({
    year, subject: x.subject || subject || 'Maths', topic: x.topic || 'General', type: ['mc', 'short', 'written'].includes(x.type) ? x.type : 'short',
    q: x.q.trim(), options: Array.isArray(x.options) ? x.options.map(String) : [], answer: (Array.isArray(x.answer) ? x.answer : [x.answer]).filter(a => a != null).map(String),
    explain: String(x.explain || ''), answerFromBooklet: !!x.answer_from_booklet, hasFigure: !!x.has_figure, page: +x.page || null }))
    .filter(x => { const k = (x.q + '|' + x.options.join('|')).toLowerCase().replace(/\s+/g, ' '); return !seen.has(k) && seen.add(k); });
}

// The admin is not technical: turn API failures into a few plain messages (each has a Chinese translation in public/i18n.js). The raw error goes to the server log.
const TOO_LONG = 'This file is too long to read in one go. Split the booklet into smaller parts and upload them one at a time.';
function friendly(status, msg) {
  if (status === 401 || status === 403) return 'The AI key on the server is not valid. Check ANTHROPIC_API_KEY in the host settings.';
  if (status === 429 || status === 529 || /overload/i.test(msg)) return 'Claude is busy right now. Please try again in a minute.';
  if (status === 413 || /too long|pages|too large|maximum/i.test(msg)) return TOO_LONG;
  return 'The AI could not read this file. Please try again, or try a smaller part of the booklet.';
}
async function extract({ buffer, mime, year, subject }) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('AI extraction needs ANTHROPIC_API_KEY set on the server.');
  const isPdf = mime === 'application/pdf';
  const block = { type: isPdf ? 'document' : 'image', source: { type: 'base64', media_type: mime, data: buffer.toString('base64') } };
  let r, j;
  try { r = await fetch((process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com') + '/v1/messages', {
    method: 'POST', signal: AbortSignal.timeout(10 * 60e3), headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: process.env.EXTRACT_MODEL || 'claude-sonnet-5-5', max_tokens: 32000,
      messages: [{ role: 'user', content: [block, { type: 'text', text: `${PROMPT}\nYear group: ${year}${subject ? `\nSubject: ${subject}` : ''}` }] }] })
  }); j = await r.json().catch(() => ({})); }
  catch (e) { console.error('extract:', e.message); throw new Error(e.name === 'TimeoutError' ? TOO_LONG : 'Could not reach Claude. Check the internet connection and try again.'); }
  if (!r.ok) { const msg = (j.error && j.error.message) || ''; console.error('extract: HTTP', r.status, msg); throw new Error(friendly(r.status, msg)); }
  return parseResponse((j.content || []).map(c => c.text || '').join(''), { year, subject });
}

// ---- Second check (F1): questions whose answer Claude wrote itself are solved again, independently, without seeing the first answer.
const VERIFY_PROMPT = `Solve each question below independently. They come from a primary-school selective-entry practice booklet. Work carefully.
Reply with ONLY a JSON array: [{"i": <number>, "answer": "<your final answer>"}].
For multiple choice, "answer" must be exactly the text of one option. For other questions give only the final answer (a number with units if needed, a word or a short phrase).
If a question cannot be answered without a missing diagram, use "answer": null.`;
const { normalize } = require('./mark');
function toNumber(x) { // "3/4", "2 3/4", "0.75", "75%", "$12", "24 cm²" -> number, or null
  const s = String(x).trim().toLowerCase().replace(/[£$,]/g, '').replace(/\s*(cm²|cm2|cm|m²|km|kg|g|ml|l|mm|m|%|degrees|°)$/, '').trim();
  let m; if ((m = /^(-?\d+)\s+(\d+)\/(\d+)$/.exec(s))) return +m[1] + (m[1].startsWith('-') ? -1 : 1) * m[2] / m[3];
  if ((m = /^(-?\d+)\/(\d+)$/.exec(s))) return +m[2] ? m[1] / m[2] : null;
  return /^-?\d+(\.\d+)?$/.test(s) ? +s : null;
}
function sameAnswer(item, other) {
  const o = String(other).trim(); if (!o) return false;
  if (item.type === 'mc') return item.answer.some(a => a.trim() === o);
  return item.answer.some(a => { if (normalize(a) === normalize(o)) return true; const x = toNumber(a), y = toNumber(o); return x !== null && y !== null && Math.abs(x - y) < 1e-9; });
}
async function verify(items) {
  const todo = items.map((x, i) => ({ x, i })).filter(({ x }) => !x.answerFromBooklet && (x.type === 'mc' || x.type === 'short') && x.answer.length && x.answer[0]);
  const out = { checked: 0, disputed: 0 };
  if (!todo.length || !process.env.ANTHROPIC_API_KEY) return out;
  let text = '';
  try { const r = await fetch((process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com') + '/v1/messages', { method: 'POST', signal: AbortSignal.timeout(5 * 60e3),
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: process.env.EXTRACT_MODEL || 'claude-sonnet-5-5', max_tokens: Math.min(16000, 1000 + todo.length * 80),
        messages: [{ role: 'user', content: VERIFY_PROMPT + '\n\n' + JSON.stringify(todo.map(({ x, i }) => ({ i, type: x.type, question: x.q, ...(x.type === 'mc' ? { options: x.options } : {}) }))) }] }) });
    if (!r.ok) { console.error('verify: HTTP', r.status); return out; }
    const j = await r.json(); text = (j.content || []).map(c => c.text || '').join(''); }
  catch (e) { console.error('verify:', e.message); return out; } // the import still succeeds; the answers just keep their "check it" marker
  let arr = []; try { arr = JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1)); } catch {}
  const second = {}; (Array.isArray(arr) ? arr : []).forEach(a => { if (a && Number.isInteger(a.i) && a.answer != null && String(a.answer).trim()) second[a.i] = String(a.answer).trim().slice(0, 200); });
  for (const { x, i } of todo) { if (!(i in second)) continue; out.checked++;
    if (sameAnswer(x, second[i])) x.verified = true; else { x.disputed = second[i]; out.disputed++; } }
  return out;
}
module.exports = { PROMPT, parseResponse, extract, friendly, verify, sameAnswer, toNumber, VERIFY_PROMPT };

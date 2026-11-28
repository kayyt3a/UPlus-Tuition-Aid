// "My mistakes" deck: a question joins when the child gets it wrong, and leaves once they get it right on two different days after their last mistake.
const CLEAR_DAYS = 2;
function deck(db, childId, isLive) {
  const wrong = db.prepare('SELECT qid, MAX(ts) lw FROM attempts WHERE child_id=? AND correct=0 GROUP BY qid').all(childId);
  if (!wrong.length) return [];
  const done = {}; db.prepare(`SELECT a.qid, COUNT(DISTINCT a.day) d FROM attempts a JOIN (SELECT qid, MAX(ts) lw FROM attempts WHERE child_id=? AND correct=0 GROUP BY qid) w ON w.qid=a.qid
    WHERE a.child_id=? AND a.correct=1 AND a.ts>w.lw GROUP BY a.qid`).all(childId, childId).forEach(r => done[r.qid] = r.d);
  return wrong.filter(w => (done[w.qid] || 0) < CLEAR_DAYS && isLive(w.qid)).map(w => ({ qid: w.qid, lastWrong: w.lw, cleared: done[w.qid] || 0 })).sort((a, b) => a.cleared - b.cleared || a.lastWrong - b.lastWrong);
}
module.exports = { deck, CLEAR_DAYS };

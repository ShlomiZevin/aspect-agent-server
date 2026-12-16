/**
 * Offline battery for the LYBI board's digest email (#1062):
 * a recipient with onlyNeedsAttention (Noa) is emailed only about tasks that
 * "Need my attention"; everyone else still gets every notification.
 * No DB, no email: services/email.service and services/comments.service are
 * stubbed, and the scheduler gets a fake db.
 *
 *   node scripts/test-task-attention-email.js
 */
const path = require('path');

const ROOT = path.join(__dirname, '..');
const sent = [];
let attention = {};
let attentionFails = false;

function stub(rel, exports) {
  const p = require.resolve(path.join(ROOT, rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}
stub('services/email.service.js', {
  sendTaskAttentionEmail: async (args) => { sent.push(args); },
  sendDeployedDigestEmail: async () => {},
});
stub('services/comments.service.js', {
  getTasksNeedingAttention: async (who) => {
    if (attentionFails) throw new Error('db down');
    return attention[who] || [];
  },
});

delete process.env.LYBI_TASK_EMAILS_ENABLED;
const scheduler = require(path.join(ROOT, 'services/emailScheduler.service.js'));

let notifications = [];
let emailed = [];
scheduler.db = {
  async query(sql, params) {
    if (/FROM task_notifications n/.test(sql) && /n\.recipient = \$1/.test(sql)) {
      return { rows: notifications.filter(n => n.recipient === params[0] && !emailed.includes(n.id)) };
    }
    if (/UPDATE task_notifications/.test(sql)) { emailed.push(...params[0]); return { rows: [] }; }
    if (/FROM tasks/.test(sql)) return { rows: params[0].map(id => ({ task_id: id, task_title: `Task ${id}`, task_status: 'todo', task_domain: 'general' })) };
    throw new Error(`unexpected query: ${sql.slice(0, 80)}`);
  },
};

let failed = 0;
function check(name, ok) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failed++;
}
function note(id, recipient, taskId, type = 'moved_to_in_progress') {
  return { id, recipient, type, created_at: new Date(), task_id: taskId, task_title: `Task ${taskId}`, task_status: 'todo', task_domain: 'general' };
}
function reset(n, att) { notifications = n; emailed = []; sent.length = 0; attention = att; attentionFails = false; }

(async () => {
  // 1. Noa: moves on tasks that don't wait for her → no email, batch marked emailed.
  reset([note(1, 'Noa', 10), note(2, 'Noa', 11, 'comment')], { Noa: [] });
  await scheduler._sendBatch('Noa');
  check('Noa: nothing waiting for her → no email', sent.length === 0);
  check('Noa: that batch is marked emailed (never resent)', emailed.includes(1) && emailed.includes(2));

  // 2. Noa: one of the tasks waits for her → an email about that task only.
  reset([note(3, 'Noa', 10), note(4, 'Noa', 12, 'comment')], { Noa: [12] });
  await scheduler._sendBatch('Noa');
  check('Noa: a task waits for her → one email', sent.length === 1);
  check('Noa: the email lists only the waiting task', sent[0] && sent[0].notifications.length === 1 && sent[0].notifications[0].task_id === 12);
  check('Noa: the whole batch is marked emailed', emailed.includes(3) && emailed.includes(4));

  // 3. Noa: other waiting tasks still show in the "still needs your attention" list.
  reset([note(5, 'Noa', 12, 'comment')], { Noa: [12, 20] });
  await scheduler._sendBatch('Noa');
  check('Noa: other waiting tasks listed under "still needs your attention"', sent[0] && sent[0].needsAttention.map(t => t.task_id).join() === '20');

  // 4. Noa: can't read "needs attention" → no email, nothing marked (next sweep retries).
  reset([note(6, 'Noa', 12)], { Noa: [12] });
  attentionFails = true;
  await scheduler._sendBatch('Noa');
  check('Noa: attention check fails → no email and nothing marked', sent.length === 0 && emailed.length === 0);

  // 5. Shlomi (no flag): every notification is emailed, as before.
  reset([note(7, 'Shlomi', 10), note(8, 'Shlomi', 11)], { Shlomi: [] });
  await scheduler._sendBatch('Shlomi');
  check('Shlomi: unchanged — every notification is emailed', sent.length === 1 && sent[0].notifications.length === 2);
  check('Shlomi: batch marked emailed', emailed.includes(7) && emailed.includes(8));

  // 6. Shlomi: attention check fails → still emailed as before.
  reset([note(9, 'Shlomi', 10)], {});
  attentionFails = true;
  await scheduler._sendBatch('Shlomi');
  check('Shlomi: attention check failing does not stop his email', sent.length === 1);

  console.log(failed ? `\n${failed} check(s) failed.` : '\nAll task attention email checks passed.');
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });

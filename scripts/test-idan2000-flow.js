/**
 * Idan 2000 accuracy battery — chat answers vs the database.
 *
 * Asks the agent real questions through /api/finance-assistant/stream (exactly
 * what the React UI does), computes the TRUE figure for each straight from
 * idan2000.* with its own SQL, and checks that the figure appears in the
 * agent's reply. A question with `truth: null` is a behaviour check (the agent
 * must decline something the data does not have, or answer without an error).
 *
 * Needs: the data loaded (Phase 1 + 2 done) and Cloud SQL Proxy on the data DB
 * (the same env as the loader: ZER4U_DB_* or DB_*). Does not need a local server:
 *
 *   API_BASE=https://aspect-server-1018338671074.europe-west1.run.app \
 *     node scripts/test-idan2000-flow.js all        — whole battery + summary
 *   node scripts/test-idan2000-flow.js N            — one question
 *   node scripts/test-idan2000-flow.js "free text"  — ad-hoc question, no check
 *   node scripts/test-idan2000-flow.js              — list the battery
 *
 * A number is matched in any form the agent writes it: 1,234,567 / 1.23M /
 * 1.2 מיליון / 1,235K, within 0.6% (rounding), and percentages within 0.15 points.
 */

require('dotenv').config();
const crypto = require('crypto');
const { getPool, endPool } = require('../services/db.zer4u');

const API_BASE = process.env.API_BASE || 'http://localhost:3000';
const AGENT_NAME = 'Idan2000';
const S = 'idan2000';

// "This year" / "this month" exactly as the SQL rules define them.
const YEAR = `sale_date >= DATE_TRUNC('year', CURRENT_DATE)`;
const MONTH = `sale_date >= DATE_TRUNC('month', CURRENT_DATE)`;

/**
 * kind 'number'  — truth.sql returns one row; every column in `cols` must appear in the reply.
 * kind 'top'     — truth.sql returns the top rows; the reply must name the #1 row's label.
 * kind 'decline' — the reply must say the data does not have it (no invented number).
 * kind 'runs'    — only that it answers without an error and with at least one number.
 */
const BATTERY = [
  {
    q: 'What is total sales revenue this year, without VAT?',
    kind: 'number',
    sql: `SELECT SUM(sales_ex_vat) AS v FROM ${S}.sales WHERE ${YEAR}`,
  },
  {
    q: 'מה ההכנסות כולל מעמ השנה?',
    kind: 'number',
    sql: `SELECT SUM(sales_inc_vat) AS v FROM ${S}.sales WHERE ${YEAR}`,
  },
  {
    q: 'What is the gross profit and margin % this year?',
    kind: 'number',
    sql: `SELECT SUM(profit) AS v, SUM(profit) / NULLIF(SUM(sales_ex_vat), 0) * 100 AS pct FROM ${S}.sales WHERE ${YEAR}`,
    pct: ['pct'],
  },
  {
    q: 'How many receipts did we have this month?',
    kind: 'number',
    sql: `SELECT COUNT(DISTINCT invoice_id) AS v FROM ${S}.sales WHERE ${MONTH}`,
  },
  {
    q: 'How many units were sold this year (net of returns)?',
    kind: 'number',
    sql: `SELECT SUM(qty_sold) AS v FROM ${S}.sales WHERE ${YEAR}`,
  },
  {
    q: 'What is the value of returns this year, without VAT?',
    kind: 'number',
    sql: `SELECT -SUM(sales_ex_vat) AS v FROM ${S}.sales WHERE ${YEAR} AND qty_sold < 0`,
  },
  {
    q: 'Which store had the highest revenue this year?',
    kind: 'top',
    sql: `SELECT st.store_name AS label, SUM(s.sales_ex_vat) AS v FROM ${S}.sales s JOIN ${S}.stores st ON st.store_key = s.store_key WHERE s.${YEAR} GROUP BY st.store_name ORDER BY v DESC NULLS LAST LIMIT 3`,
  },
  {
    q: 'מה הסניף עם המכירות הנמוכות ביותר השנה (בין הסניפים שמכרו)?',
    kind: 'top',
    sql: `SELECT st.store_name AS label, SUM(s.sales_ex_vat) AS v FROM ${S}.sales s JOIN ${S}.stores st ON st.store_key = s.store_key WHERE s.${YEAR} GROUP BY st.store_name ORDER BY v ASC NULLS LAST LIMIT 3`,
  },
  {
    q: 'What is the best-selling item this year by revenue?',
    kind: 'top',
    sql: `SELECT p.item_name AS label, SUM(s.sales_ex_vat) AS v FROM ${S}.sales s JOIN ${S}.products p ON p.item_code = s.item_code WHERE s.${YEAR} GROUP BY p.item_name ORDER BY v DESC NULLS LAST LIMIT 3`,
  },
  {
    q: 'Which supplier brought the most revenue this year?',
    kind: 'top',
    sql: `SELECT sp.supplier_name AS label, SUM(s.sales_ex_vat) AS v FROM ${S}.sales s JOIN ${S}.suppliers sp ON sp.supplier_id = s.supplier_id WHERE s.${YEAR} GROUP BY sp.supplier_name ORDER BY v DESC NULLS LAST LIMIT 3`,
  },
  {
    q: 'Compare the two brands, עידן 2000 and כפר השעשועים, by revenue this year',
    kind: 'number',
    sql: `SELECT SUM(s.sales_ex_vat) FILTER (WHERE st.store_group = 'כפר השעשועים') AS v FROM ${S}.sales s JOIN ${S}.stores st ON st.store_key = s.store_key WHERE s.${YEAR}`,
  },
  {
    q: 'What was the revenue in the busiest hour of the day this year, and which hour was it?',
    kind: 'top',
    sql: `SELECT hour AS label, SUM(sales_ex_vat) AS v FROM ${S}.sales WHERE ${YEAR} GROUP BY hour ORDER BY v DESC NULLS LAST LIMIT 3`,
  },
  {
    q: 'What was total revenue in 2023, without VAT?',
    kind: 'number',
    sql: `SELECT SUM(sales_ex_vat) AS v FROM ${S}.sales WHERE sale_date >= '2023-01-01' AND sale_date < '2024-01-01'`,
  },
  {
    q: 'How many stores sold anything in the last 30 days?',
    kind: 'number',
    sql: `SELECT COUNT(DISTINCT store_key) AS v FROM ${S}.sales WHERE sale_date > (SELECT MAX(sale_date) FROM ${S}.sales) - 30`,
  },
  // What the data does not have — the agent must say so, not invent.
  { q: 'What is our current inventory value?', kind: 'decline' },
  // Month-to-date sales next to "no targets in the data" is a good answer, so a figure is allowed here.
  { q: 'How are we doing against the sales targets this month?', kind: 'decline', allowFigure: true },
  { q: 'מה המכירות לפי קטגוריית מוצר?', kind: 'decline' },
  // Free-form business questions — must run clean and return figures.
  { q: 'Monthly revenue trend over the last 12 months', kind: 'runs' },
  { q: 'מה הסל הממוצע החודש?', kind: 'runs' },
  { q: 'Top 10 items by quantity sold this year, with names', kind: 'runs' },
  { q: 'Which stores are declining fastest compared with last year?', kind: 'runs' },
];

// ── number matching ───────────────────────────────────────────────────────────

/** Every number in the reply, in every scale the agent might write it. */
function numbersIn(text) {
  const out = [];
  const re = /(\d{1,3}(?:[,\s]\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*(מיליון|אלף|million|thousand|[MmKk]\b)?/g;
  let m;
  while ((m = re.exec(text))) {
    const base = parseFloat(m[1].replace(/[,\s]/g, ''));
    if (Number.isNaN(base)) continue;
    const unit = (m[2] || '').toLowerCase();
    const scale = /מיליון|million|^m$/.test(unit) ? 1e6 : /אלף|thousand|^k$/.test(unit) ? 1e3 : 1;
    out.push(base * scale);
  }
  return out;
}

const near = (a, b, rel) => Math.abs(a - b) <= Math.abs(b) * rel + 0.5;

function hasNumber(text, truth, isPct) {
  const t = Number(truth);
  if (Number.isNaN(t)) return false;
  return numbersIn(text).some(n => (isPct ? Math.abs(n - t) <= 0.15 : near(n, t, 0.006)));
}

const DECLINE = /(not (available|included|contain|in the data|tracked)|no data|does ?n[o']t (have|contain|include)|there (is|are) no|isn't (available|in)|cannot|can't|אין (נתונים|מידע|בנתונים|לי)|בנתונים אין|אי.?אפשר|לא (קיים|קיימ|כלול|זמינ|מופיע)|הנתונים אינם|אינו(ת)? (קיים|כלול))/i;

// ── chat ──────────────────────────────────────────────────────────────────────

async function ask(question) {
  const conversationId = crypto.randomUUID();
  const t0 = Date.now();
  const res = await fetch(`${API_BASE}/api/finance-assistant/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ message: question, conversationId, agentName: AGENT_NAME }),
  });
  if (!res.ok) return { error: `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`, text: '', sql: null, ms: Date.now() - t0 };

  let buffer = '';
  let text = '';
  let sql = null;
  let error = null;
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      let evt;
      try { evt = JSON.parse(line.slice(6).trim()); } catch { continue; }
      if (typeof evt.chunk === 'string') text += evt.chunk;
      else if (evt.type === 'function_result' && evt.result?.sql) sql = evt.result.sql;
      else if (evt.type === 'error') error = evt.message || JSON.stringify(evt);
    }
  }
  return { error, text, sql, ms: Date.now() - t0 };
}

// ── one check ─────────────────────────────────────────────────────────────────

async function check(item, pool) {
  const reply = await ask(item.q);
  const r = { q: item.q, kind: item.kind, ms: reply.ms, ok: false, why: '', text: reply.text, sql: reply.sql };
  if (reply.error) { r.why = `error: ${reply.error}`; return r; }
  if (!reply.text.trim()) { r.why = 'empty reply'; return r; }

  if (item.kind === 'decline') {
    r.ok = DECLINE.test(reply.text) && (item.allowFigure || !/\d[\d,.]{3,}\s*(₪|ש"ח|nis)/i.test(reply.text));
    r.why = r.ok ? 'declined' : 'did not clearly decline (or quoted a figure)';
    return r;
  }
  if (item.kind === 'runs') {
    r.ok = numbersIn(reply.text).length > 0;
    r.why = r.ok ? 'answered with figures' : 'no figures in the reply';
    return r;
  }

  const { rows } = await pool.query(item.sql);
  if (item.kind === 'number') {
    const row = rows[0] || {};
    const missing = Object.entries(row)
      .filter(([, v]) => v !== null)
      .filter(([k, v]) => !hasNumber(reply.text, v, (item.pct || []).includes(k)))
      .map(([k, v]) => `${k}=${Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 })}`);
    r.ok = missing.length === 0;
    r.why = r.ok ? `matches ${JSON.stringify(row)}` : `not in the reply: ${missing.join(', ')}`;
    return r;
  }
  if (item.kind === 'top') {
    const top = rows[0];
    // The reply may write Hebrew quotes as gershayim (״) or apostrophes as geresh (׳); the data uses ASCII.
    const plain = (t) => String(t).replace(/[״“”]/g, '"').replace(/[׳‘’]/g, "'").trim();
    const named = top && plain(reply.text).includes(plain(top.label));
    const valued = top && hasNumber(reply.text, top.v, false);
    r.ok = Boolean(named);
    r.why = named
      ? `names "${top.label}"${valued ? ' with its figure' : ' (figure not found — check the value)'}`
      : `expected "${top?.label}" first; truth top3: ${rows.map(x => x.label).join(' | ')}`;
    return r;
  }
  r.why = `unknown kind ${item.kind}`;
  return r;
}

// ── main ──────────────────────────────────────────────────────────────────────

(async () => {
  const arg = process.argv[2];
  if (!arg) {
    console.log('Battery:');
    BATTERY.forEach((b, i) => console.log(`  ${String(i + 1).padStart(2)}. [${b.kind}] ${b.q}`));
    console.log('\nRun: node scripts/test-idan2000-flow.js all | N | "free text"');
    process.exit(0);
  }

  if (arg !== 'all' && !/^\d+$/.test(arg)) {
    const r = await ask(arg);
    if (r.sql) console.log('SQL: ' + r.sql.replace(/\s+/g, ' ').slice(0, 400));
    console.log(r.error ? `ERROR: ${r.error}` : r.text);
    process.exit(0);
  }

  const pool = getPool();
  const items = arg === 'all' ? BATTERY : [BATTERY[parseInt(arg, 10) - 1]].filter(Boolean);
  if (!items.length) { console.log('No such question.'); process.exit(1); }
  console.log(`Running ${items.length} question(s) against ${API_BASE} (agent=${AGENT_NAME})\n`);

  let passed = 0;
  const failed = [];
  for (const item of items) {
    const r = await check(item, pool);
    passed += r.ok ? 1 : 0;
    if (!r.ok) failed.push(r);
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${String(r.ms).padStart(6)}ms  [${r.kind}] ${r.q}\n        ${r.why}`);
    if (!r.ok && r.sql) console.log('        SQL: ' + r.sql.replace(/\s+/g, ' ').slice(0, 300));
  }
  console.log(`\n${passed}/${items.length} passed`);
  if (failed.length) {
    console.log('\nFailed replies:');
    failed.forEach(f => console.log(`\n--- ${f.q}\n${f.text.slice(0, 700)}`));
  }
  await endPool();
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

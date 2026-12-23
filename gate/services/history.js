/**
 * Lybi Gate — the records of before #1035 (gate_records), read only.
 *
 * Gate used to save every record through its own field policy. Nothing writes
 * here any more, and nothing is sent from here. data = { <field>: { a, v?, t?,
 * enc?, empty? } } as that policy left it: pass {v} · token {t, enc} · enc
 * {enc} · conv {v, enc} · hide {}. `enc` was sealed with the bank's public
 * key, so only the bank opens it; it is not handed out either.
 * The policies themselves stay in gate_policy_versions, unread.
 */

const db = require('../../services/db.pg');

const shape = r => ({
  id: r.id, source: r.source, externalRef: r.external_ref, createdAt: r.created_at,
  data: Object.fromEntries(Object.entries(r.data || {}).map(([k, { enc, ...x }]) => [k, { ...x, ...(enc && { sealed: true }) }])),
});

async function list({ limit = 50 } = {}) {
  const n = Math.max(1, Math.min(200, Number(limit) || 50));
  const { rows } = await db.query(`SELECT * FROM gate_records WHERE source <> 'bank' ORDER BY created_at DESC LIMIT $1`, [n]);
  return rows.map(shape);
}

async function get(id) {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(String(id))) return null;
  const { rows } = await db.query(`SELECT * FROM gate_records WHERE id = $1`, [id]);
  if (!rows[0]) return null;
  const { rows: answers } = await db.query(`SELECT * FROM gate_records WHERE parent_id = $1 ORDER BY created_at DESC`, [id]);
  return { ...shape(rows[0]), answers: answers.map(shape) };
}

module.exports = { list, get };

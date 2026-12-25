/**
 * Stand-ins for the access lock's tables, Google and the conversations — for
 * the batteries that run its real code with no database
 * (test-access-lock.js, test-access-client.js). In-memory, this process only.
 */

const T = { access: [], people: new Map(), keys: [], config: new Map(), log: [], down: false, inserts: 0 };

/** The finite set of statements access/ sends — anything else is a failure. */
async function fakeQuery(sql, p = []) {
  if (T.down) throw new Error('database down');
  const s = sql.replace(/\s+/g, ' ').trim();
  const rows = r => ({ rows: r, rowCount: r.length });
  // The stand-in obeys the statement's own condition: dropping it from the SQL fails here.
  const live = k => !/revoked_at IS NULL/.test(s) || !k.revoked_at;
  if (s.startsWith('INSERT INTO provider_config')) { if (!T.config.has(p[0])) T.config.set(p[0], p[1]); return rows([]); }
  if (s.startsWith('SELECT value FROM provider_config')) return rows(T.config.has(p[0]) ? [{ value: T.config.get(p[0]) }] : []);
  if (s === 'SELECT kind, value FROM builder_access') return rows(T.access);
  if (s.startsWith('SELECT email, name, hd, roster_name')) return rows(T.people.has(p[0]) ? [T.people.get(p[0])] : []);
  if (s.startsWith('INSERT INTO builder_people')) {
    const old = T.people.get(p[0]) || { roster_name: null, sessions_valid_after: null, blocked_at: null };
    T.people.set(p[0], { ...old, email: p[0], google_sub: p[1], name: p[2], hd: p[3], last_signed_in_at: new Date() });
    return rows([]);
  }
  if (s.startsWith('UPDATE builder_people SET sessions_valid_after')) { T.people.get(p[0]).sessions_valid_after = new Date(); return rows([]); }
  if (s.startsWith("SELECT id, created_at, last_used_at FROM access_keys")) return rows(T.keys.filter(k => k.kind === 'mcp' && k.email === p[0] && live(k)));
  if (s.startsWith('INSERT INTO access_keys (id, kind, scope, email)')) {
    if (!T.keys.some(k => k.kind === 'mcp' && k.email === p[1] && !k.revoked_at)) T.keys.push({ id: p[0], kind: 'mcp', scope: 'mcp', email: p[1], created_at: new Date(), last_used_at: null });
    return rows([]);
  }
  if (s.startsWith('INSERT INTO access_keys (id, kind, scope, label')) { T.keys.push({ id: p[0], kind: 'service', scope: p[1], label: p[2], key_hash: p[3] }); return rows([]); }
  if (s.startsWith('UPDATE access_keys SET revoked_at')) { const hit = T.keys.filter(k => k.kind === 'mcp' && k.email === p[0] && live(k)); hit.forEach(k => { k.revoked_at = new Date(); }); return rows(hit); }
  if (s.startsWith('UPDATE access_keys SET last_used_at')) { T.keys.filter(k => k.id === p[0]).forEach(k => { k.last_used_at = new Date(); }); return rows([]); }
  if (s.startsWith('SELECT email FROM access_keys')) return rows(T.keys.filter(k => k.id === p[0] && k.kind === 'mcp' && live(k)));
  if (s.startsWith('SELECT label, scope, key_hash FROM access_keys')) return rows(T.keys.filter(k => k.id === p[0] && k.kind === 'service' && live(k)));
  if (s.startsWith('INSERT INTO builder_write_log')) { T.log.push({ who: p[0], via: p[1], key_id: p[2], method: p[3], path: p[4], agent_slug: p[5], status: p[6] }); return rows([]); }
  if (s.startsWith('SELECT at, who, via')) return rows(T.log.filter(l => l.agent_slug === p[0]));
  if (s.startsWith('SELECT agent_id FROM manage_access')) return rows(p[0] === 'manager@bank.co.il' ? [{ agent_id: 'agent_x' }] : []);
  throw new Error(`unexpected SQL: ${s.slice(0, 90)}`);
}

// Users and conversations, for the guard.
const USERS = new Map(); // externalId → { id, externalId }
const CONVS = new Map(); // id → { conversation, owner }
let nextUser = 100;

/** Put a stand-in in place of a module of this repository (path from its root). */
function stub(file, exports) {
  const p = require.resolve(`../../${file}`);
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}

/** One conversation of `userId` (kind = metadata.kind; `k` = conversations.kind). */
const conv = (id, kind, userId, k = 'user') => CONVS.set(id, {
  conversation: { id, userId, kind: k, metadata: kind ? { kind, agentSlug: 'acme' } : null },
  owner: [...USERS.values()].find(u => u.id === userId) || { id: userId, externalId: `u${userId}` },
});

/** Put them in place. Call before requiring anything of access/. */
function install() {
  stub('services/db.pg', { query: fakeQuery, getDrizzle: () => { throw new Error('no drizzle here'); } });
  // Google, as services/google-auth.service.js returns it (its own code is checked in B1).
  const google = {
    isConfigured: () => true, CLIENT_ID: 'test-client',
    verify: async t => { if (!t || t === 'forged') throw Object.assign(new Error('no'), { name: 'AuthError', code: 401 }); return JSON.parse(t); },
  };
  stub('services/google-auth.service', google);
  const owner = require('../../builder/services/conversationOwner');
  Object.assign(owner, {
    findConversation: async id => { if (T.down) throw new Error('database down'); return CONVS.get(Number(id)) || null; },
    findOwner: async x => { if (T.down) throw new Error('database down'); return USERS.get(String(x)) || null; },
    createAnonymousOwner: async (x, o = {}) => { if (owner.isAccountId(x)) throw new Error('account id'); T.inserts++; const u = { id: nextUser++, externalId: String(x), openedBy: o.openedBy || null }; USERS.set(u.externalId, u); return u; },
    agentExists: async s => s === 'acme',
  });
  return { google, owner };
}

module.exports = { T, USERS, CONVS, stub, install, conv };

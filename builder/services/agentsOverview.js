/**
 * Every agent on one page (#1118) — the management center's "סוכנים" page
 * (GET /api/manage/agents-overview) and the Builder MCP
 * (GET /builder/mcp/agents-overview). One row per agent: the version customers
 * get and when it was published, its WhatsApp numbers, its demo users, its
 * other channels and its last conversation. Read only; each part comes from
 * the service that owns it. A part that can't be read is null; the rest shows.
 *
 * ── Which agents ───────────────────────────────────────────────────
 * The management center's list: archived agents and test agents (a Builder
 * test domain, #1064) are left out.
 *
 * ── Published ──────────────────────────────────────────────────────
 * builder_agents.published_version_id, its number, and its date
 * (agentPublishes.js; null = published before dates were kept).
 * `unpublishedChanges`: the active version of the agent, or of one of its
 * published crews, is newer than the published one. A crew with no published
 * version of its own is served active, so it has nothing waiting.
 *
 * ── WhatsApp ───────────────────────────────────────────────────────
 * One entry per number: `isDefault` = the number's own agent (numbers.js);
 * `routedPhones` = the people whose phone is matched to this agent there
 * (phones.js).
 *
 * ── Other channels: connected in practice ──────────────────────────
 *   web    customers have talked to it in the site chat (every agent has a
 *          chat address, so having one says nothing)
 *   voice  a voice page of this environment (VOICE_PAGES) speaks with it
 *
 * ── Last conversation ──────────────────────────────────────────────
 * The latest customer message in a customer channel (site chat, WhatsApp,
 * voice); the Builder's test chat and simulations are not conversations here.
 */

const db = require('../../services/db.pg');
const manageAccess = require('./manageAccess');
const manageUsers = require('./manageUsers');
const publishes = require('./agentPublishes');
const { CHANNEL_SQL, CUSTOMER_CHANNELS } = require('./conversationChannel');
const waNumbers = require('../../whatsappWebhook/numbers');
const waPhones = require('../../whatsappWebhook/phones');
const voice = require('../../voiceChannel/config');

const orNull = (promise, what) => promise.catch(e => { console.warn(`[agents-overview] ${what} failed:`, e.message); return null; });

async function published() {
  const [{ rows }, dates] = await Promise.all([
    db.query(
      `SELECT a.id, a.published_version_id, pv.number AS published_number, av.number AS active_number,
              EXISTS (
                SELECT 1 FROM builder_crews c
                  JOIN builder_crew_versions cp ON cp.id = c.published_version_id
                  JOIN builder_crew_versions ca ON ca.id = c.active_version_id
                 WHERE c.agent_id = a.id AND ca.number > cp.number
              ) AS crew_newer
         FROM builder_agents a
         LEFT JOIN builder_agent_versions pv ON pv.id = a.published_version_id
         LEFT JOIN builder_agent_versions av ON av.id = a.active_version_id`),
    publishes.dates(),
  ]);
  return new Map(rows.map(r => [r.id, r.published_number == null ? { published: null, unpublishedChanges: false } : {
    published: { version: r.published_number, at: dates.get(`${r.id}|${r.published_version_id}`) || null },
    unpublishedChanges: r.active_number > r.published_number || !!r.crew_newer,
  }]));
}

/** agent id → [{ phoneNumberId, phone, name, isDefault, routedPhones }] */
async function whatsapp() {
  const [{ numbers }, phones] = await Promise.all([waNumbers.listNumbers({ changesLimit: 1 }), waPhones.list()]);
  const out = new Map();
  const entry = (agentId, n) => {
    if (!out.has(agentId)) out.set(agentId, []);
    const list = out.get(agentId);
    let e = list.find(x => x.phoneNumberId === n.phoneNumberId);
    if (!e) {
      e = { phoneNumberId: n.phoneNumberId, phone: n.displayPhone || null, name: n.name || null, isDefault: false, routedPhones: [] };
      list.push(e);
    }
    return e;
  };
  for (const n of numbers) if (n.agent) entry(n.agent.id, n).isDefault = true;
  const known = new Map(numbers.map(n => [n.phoneNumberId, n]));
  for (const [phoneNumberId, list] of Object.entries(phones)) {
    for (const p of list) if (p.agent) entry(p.agent.id, known.get(phoneNumberId) || { phoneNumberId }).routedPhones.push(p.phone);
  }
  return out;
}

/** agent slug → its demo users' count — the users page's own list and kinds. */
async function demoCounts() {
  const { users } = await manageUsers.listUsers();
  const out = new Map();
  for (const u of users) if (u.kind === 'demo') out.set(u.agentSlug, (out.get(u.agentSlug) || 0) + 1);
  return out;
}

/** agent slug (lower case) → [{ channel, at }], the latest first. */
async function customerChannels() {
  const { rows } = await db.query(
    `SELECT lower(a.url_slug) AS slug, ${CHANNEL_SQL} AS channel, MAX(c.last_user_message_at) AS at
       FROM conversations c JOIN agents a ON a.id = c.agent_id
      WHERE c.kind = 'user' AND c.metadata->>'kind' = 'live' AND c.status <> 'deleted' AND c.last_user_message_at IS NOT NULL
      GROUP BY 1, 2
      ORDER BY 3 DESC`);
  const out = new Map();
  for (const r of rows) {
    if (!CUSTOMER_CHANNELS.includes(r.channel)) continue;
    if (!out.has(r.slug)) out.set(r.slug, []);
    out.get(r.slug).push({ channel: r.channel, at: new Date(r.at).toISOString() });
  }
  return out;
}

/** The slugs (lower case) a voice page of this environment speaks with. */
function voiceSlugs() {
  if (!voice.enabled()) return new Set();
  return new Set(Object.values(voice.pages().pages).filter(p => p.provider || p.speech).map(p => p.slug.toLowerCase()));
}

/**
 * @returns {Promise<{ checkedAt: string, agents: Array<{ id, slug, name,
 *   published: { version: number, at: string|null } | null, unpublishedChanges: boolean,
 *   whatsapp: Array<{ phoneNumberId, phone, name, isDefault, routedPhones }> | null,
 *   demoUsers: number | null, channels: string[] | null,
 *   lastConversation: { at, channel } | null }> }>}
 */
async function overview() {
  const [all, pub, wa, demo, talked] = await Promise.all([
    manageAccess.agentsFor({ all: true, agentIds: [] }),
    published(),
    orNull(whatsapp(), 'WhatsApp'),
    orNull(demoCounts(), 'demo users'),
    orNull(customerChannels(), 'conversations'),
  ]);
  const spoken = voiceSlugs();
  return {
    checkedAt: new Date().toISOString(),
    agents: all.filter(a => !a.archived && !a.test).map(a => {
      const key = a.slug.toLowerCase();
      const used = talked ? talked.get(key) || [] : null;
      return {
        id: a.id, slug: a.slug, name: a.name,
        ...(pub.get(a.id) || { published: null, unpublishedChanges: false }),
        whatsapp: wa ? wa.get(a.id) || [] : null,
        demoUsers: demo ? demo.get(a.slug) || 0 : null,
        channels: used && [...(used.some(c => c.channel === 'web') ? ['web'] : []), ...(spoken.has(key) ? ['voice'] : [])],
        lastConversation: used && used[0] ? used[0] : null,
      };
    }),
  };
}

module.exports = { overview };

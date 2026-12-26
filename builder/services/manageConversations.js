/**
 * The management center's conversations page (task #1066) — Admin's
 * conversation list and reader (builder/services/conversationReader.js)
 * for /lybi/manage/<scope>/conversations, plus what the management center
 * already knows about each customer conversation: its problems
 * (customerProblems.js — the same words as the problems page).
 *
 * The list: every Builder conversation whose LAST ACTIVITY is in the
 * period (today / week / from–to, Israel days — customerProblems' period),
 * newest first, 50 a page; search by conversation number or customer;
 * a channel filter (whatsapp · web · voice · builder · simulation) with
 * counts. A customer conversation carries its status ('act' | 'info' |
 * 'ok') and its leading problem. The problems page's tiles open this page
 * with `filter` (act · ok · problems · slow · test, #1001): the list then
 * keeps the conversations that tile counted.
 *
 * The reader: one conversation turn by turn — every message (each reply
 * with how long the person waited), every add-on run, the profile and the
 * the Profiler panels — and, on a customer conversation, its problems under
 * the message they happened on. On a WhatsApp conversation every message that
 * went out on WhatsApp carries `whatsapp`: where it got to — sent / delivered /
 * read / failed with Meta's reason (whatsappWebhook/delivery.js, #1100).
 */

const reader = require('./conversationReader');
const customerProblems = require('./customerProblems');
const manageConversation = require('./manageConversation');
const waDelivery = require('../../whatsappWebhook/delivery');

const FILTERS = ['act', 'ok', 'problems', 'slow', 'test'];
const PAGE = 50;

/** The rows a tile counted — the same rule as customerProblems.tally. */
function keeps(filter, row, problemOf) {
  const probs = row.problemIds.map(id => problemOf.get(id)).filter(Boolean);
  switch (filter) {
    case 'act': return row.status === 'act';
    case 'ok': return row.status !== 'act';
    case 'problems': return row.problemIds.length > 0;
    case 'slow': return probs.some(x => x.type === 'slow_reply');
    case 'test': return row.audience === 'test' && row.problemIds.length > 0;
    default: return true;
  }
}

/**
 * @param {object} a
 * @param {string|null} a.slug        one agent, or null = every Builder agent
 * @param {object} a.period           { range } or { from, to } — as customerProblems.listConversations
 * @param {string} [a.q] [a.channel] [a.filter]
 * @param {number} [a.page]           1-based
 * @returns {Promise<{ range, from, to, fromDay, toDay, maxRangeDays, checkedAt, total, page, pageSize,
 *   channelCounts, filter, conversations, problems }>}  problems: the leading problem of each row that has one.
 */
async function listPage({ slug = null, period = {}, q = '', channel = null, filter = null, page = 1 } = {}) {
  const status = await customerProblems.listConversations({ slug, ...period });
  const problemOf = new Map(status.problems.map(x => [x.id, x]));
  const byConv = new Map(status.conversations.filter(r => r.conversationId).map(r => [r.conversationId, r]));
  const f = FILTERS.includes(filter) ? filter : null;
  const ids = f ? status.conversations.filter(r => r.conversationId && keeps(f, r, problemOf)).map(r => r.conversationId) : null;
  const n = Math.max(Number(page) || 1, 1);
  const list = await reader.listPage({
    slug, q, channel, ids,
    fromTs: new Date(status.from), toTs: new Date(status.to),
    // #1064: "all agents" leaves test agents out, as the problems page does.
    builderOnly: true, realAgentsOnly: true, limit: PAGE, offset: (n - 1) * PAGE,
  });
  const leads = new Map();
  const conversations = list.conversations.map(c => {
    const s = byConv.get(c.id);
    const lead = s && s.problemIds.length ? problemOf.get(s.problemIds[0]) : null;
    if (lead) leads.set(lead.id, lead);
    return {
      ...c,
      status: s ? s.status : null,
      problemIds: s ? s.problemIds : [],
    };
  });
  return {
    range: status.range, from: status.from, to: status.to, fromDay: status.fromDay, toDay: status.toDay,
    maxRangeDays: status.maxRangeDays, checkedAt: status.checkedAt,
    total: list.total,
    page: n,
    pageSize: PAGE,
    channelCounts: list.counts.byChannel,
    filter: f,
    conversations,
    problems: [...leads.values()],
  };
}

/**
 * One conversation for the reader — null when it is not a conversation of
 * this agent.
 */
async function readerOf({ slug, conversationId }) {
  const data = await reader.overview({ slug, conversationId, withMessages: true });
  if (!data) return null;
  const isCustomer = data.conversation.source === 'live';
  const problems = isCustomer
    ? await customerProblems.problemsOfConversation({ slug, conversationId: data.conversation.id, since: data.conversation.createdAt })
    : [];
  const shown = data.messages.map(m => ({ id: m.id, at: m.createdAt ? new Date(m.createdAt).toISOString() : null }));
  const delivery = data.conversation.channel === 'whatsapp' ? await waDelivery.forConversation(data.conversation.id) : null;
  return {
    ...data,
    messages: delivery ? data.messages.map(m => ({ ...m, whatsapp: delivery.get(m.id) || null })) : data.messages,
    problems: problems.map(p => ({ ...p, anchorMessageId: manageConversation._internal.anchorOf(p, shown) })),
  };
}

module.exports = { listPage, readerOf, FILTERS, PAGE };

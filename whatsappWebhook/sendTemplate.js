/**
 * Sending one of the number's approved templates on its own, from a WhatsApp
 * conversation in the management center (#1101).
 *
 * The same path as a trigger's template (outbox.js, #1094): Meta's approved
 * list read live (templates.listAll), meta.sendTemplate, and a 'sent' row
 * with its wamid and payload.template — so its sent → delivered → read
 * statuses show like any other message (delivery.js, #1100). The template's
 * words, with the values filled in, become a message of the conversation
 * (role 'assistant', metadata.whatsappTemplate), like a trigger's message:
 * the reader shows it, and the agent reads it in the conversation from its
 * next turn. Written in the phone's turn order (agentTurn.inPhoneOrder), so
 * it never lands in the middle of a turn.
 *
 * Only to the conversation the phone's next message comes back to: the agent
 * answering the phone on that number now (numbers.agentFor — its own match,
 * else the number's) is this conversation's agent, and it is the newest
 * WhatsApp conversation of that person with that agent on that number.
 * Otherwise the answer would land in another conversation.
 */
const db = require('../services/db.pg');
const meta = require('./meta');
const numbers = require('./numbers');
const templates = require('./templates');
const events = require('./events');
const agentTurn = require('./agentTurn');

class SendError extends Error {
  constructor(message, status = 400, code = 'bad_request', extra = {}) {
    super(message);
    this.name = 'SendError';
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

/** The conversation (of this agent) and the phone / number it is on. */
async function conversationOf(slug, conversationId) {
  const id = Number(conversationId);
  if (!Number.isInteger(id) || id <= 0) throw new SendError(`No conversation ${conversationId}.`, 404, 'not_found');
  const { rows } = await db.query(
    `SELECT c.id, c.user_id, c.channel, c.metadata, a.url_slug
       FROM conversations c JOIN agents a ON a.id = c.agent_id WHERE c.id = $1`, [id]);
  const c = rows[0];
  if (!c || c.url_slug !== slug) throw new SendError(`No conversation ${conversationId} on this agent.`, 404, 'not_found');
  const wa = c.metadata && c.metadata.whatsapp;
  if (c.channel !== 'whatsapp' || !wa || !wa.phone || !wa.phoneNumberId) {
    throw new SendError('This conversation is not a WhatsApp conversation.', 400, 'not_whatsapp');
  }
  return { id: c.id, userId: c.user_id, agentSlug: (c.metadata && c.metadata.agentSlug) || slug, phone: String(wa.phone), phoneNumberId: String(wa.phoneNumberId) };
}

/** Does the phone's next message come back to this conversation? → null, or { code, message, … } */
async function elsewhere(conv) {
  const answering = await numbers.agentFor(conv.phoneNumberId, conv.phone);
  if (!answering) {
    return { code: 'phone_elsewhere', message: 'No agent answers this phone on the number now (the default reply does): its answer would not come back to this conversation.', agent: null };
  }
  const names = await numbers.agentNames([answering]);
  const agent = names.get(answering) || { id: answering, slug: null, name: answering };
  if (agent.slug !== conv.agentSlug) {
    return { code: 'phone_elsewhere', message: `This phone is answered by ${agent.name} on the number now: its answer would go to that agent's conversation.`, agent };
  }
  const { rows } = await db.query(
    `SELECT id FROM conversations
      WHERE user_id = $1 AND channel = 'whatsapp' AND metadata->>'agentSlug' = $2
        AND metadata->'whatsapp'->>'phoneNumberId' = $3
      ORDER BY id DESC LIMIT 1`, [conv.userId, conv.agentSlug, conv.phoneNumberId]);
  if (rows[0] && rows[0].id !== conv.id) {
    return { code: 'newer_conversation', message: `This person has a newer conversation (#${rows[0].id}): their answer would go there.`, conversationId: rows[0].id };
  }
  return null;
}

const shownTemplate = t => ({
  name: t.name, language: t.language, category: t.category, header: t.header || null, text: t.text,
  variables: t.variables || [], parameterFormat: t.parameterFormat || 'POSITIONAL',
});

/**
 * What the send window needs: the phone, the number, whether a template can
 * go to this conversation now (and why not), and the number's WhatsApp
 * account's APPROVED templates that can be filled here.
 * → { phone, phoneNumberId, displayPhone, numberName, blocked, templates, notFillable, metaError, metaErrorCode }
 */
async function options({ slug, conversationId }) {
  const conv = await conversationOf(slug, conversationId);
  const blocked = await elsewhere(conv);
  let list = [];
  let metaError = null;
  let metaErrorCode = null;
  let number = null;
  try {
    const [all, nums] = await Promise.all([templates.listAll(), meta.listNumbers()]);
    list = all;
    number = nums.find(n => n.phoneNumberId === conv.phoneNumberId) || null;
  } catch (err) {
    metaError = err.message;
    metaErrorCode = err.code || 'meta_failed';
  }
  const approved = list.filter(t => t.status === templates.APPROVED);
  return {
    conversationId: conv.id,
    phone: conv.phone,
    phoneNumberId: conv.phoneNumberId,
    displayPhone: number ? number.displayPhone : null,
    numberName: number ? number.name : null,
    blocked,
    templates: approved.filter(t => t.fillable).map(shownTemplate),
    // Approved, but with a blank we can't fill here (media header, a code button…).
    notFillable: approved.filter(t => !t.fillable).map(t => ({ name: t.name, language: t.language })),
    metaError,
    metaErrorCode,
  };
}

/**
 * Send it. → { messageId, wamid, text, template: { name, language } }
 * Refusals are SendError / TemplatesError (status + code); Meta's refusal is
 * a MetaError — nothing is written then.
 */
async function send({ slug, conversationId, template, values, actor = null }) {
  const conv = await conversationOf(slug, conversationId);
  const name = String((template && template.name) || '').trim();
  const language = String((template && template.language) || '').trim();
  if (!name || !language) throw new SendError('Say which template: { name, language }.', 400, 'template_required');
  let list;
  try {
    list = await templates.listAll({ fresh: true });
  } catch (err) {
    if (err && err.code === 'whatsapp_not_configured') throw new SendError(err.message, 503, 'whatsapp_not_configured');
    throw new SendError(`Can't read the templates from Meta right now: ${err.message}`, 502, 'meta_unreachable');
  }
  const t = list.find(x => x.name === name && x.language === language);
  if (!t) throw new SendError(`No template "${name}" in "${language}" in this WhatsApp account.`, 404, 'template_not_found');
  if (t.status !== templates.APPROVED) throw new SendError(`"${name}" is not approved by Meta (${t.status || 'no status'}).`, 400, 'template_not_approved');
  if (!t.fillable) throw new SendError(`"${name}" has a media header or a special button; it can't be sent from here.`, 400, 'template_not_fillable');
  const clean = templates.checkValues(t, values);
  const text = templates.render(t, clean);
  const components = templates.componentsFor(t, clean);

  return agentTurn.inPhoneOrder(conv.phoneNumberId, conv.phone, async () => {
    const blocked = await elsewhere(conv);
    if (blocked) throw new SendError(blocked.message, 409, blocked.code, { detail: blocked });
    const out = await meta.sendTemplate(conv.phoneNumberId, conv.phone, { name: t.name, language: t.language, components });
    const client = await db.getClient();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `INSERT INTO messages (conversation_id, role, content, metadata) VALUES ($1, 'assistant', $2, $3) RETURNING id`,
        [conv.id, text, JSON.stringify({ whatsappTemplate: { name: t.name, language: t.language, by: actor } })]);
      const messageId = rows[0].id;
      await events.recordSent({
        phoneNumberId: conv.phoneNumberId, to: conv.phone, text, wamid: out.wamid, replyTo: null, handledBy: 'manage',
        agentId: (await numbers.agentFor(conv.phoneNumberId, conv.phone)) || null, conversationId: conv.id, messageId, msgType: 'template',
        payload: { template: { name: t.name, language: t.language }, values: clean, by: actor, request: out.request, response: out.response },
      }, client);
      await client.query('COMMIT');
      return { messageId, wamid: out.wamid, text, template: { name: t.name, language: t.language } };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      // It went out at Meta: say so, the person must not send it again.
      throw Object.assign(new SendError(`The template went out on WhatsApp, but it could not be written in the conversation: ${err.message}`, 500, 'sent_not_recorded'), { wamid: out.wamid });
    } finally {
      client.release();
    }
  });
}

module.exports = { SendError, options, send, _internals: { conversationOf, elsewhere } };

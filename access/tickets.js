/**
 * A file ticket: `?ticket=…` on the few addresses a browser opens by itself
 * (a link to a file, an <img>) and so cannot send a header on. It is tied to
 * the person, lives TICKET_MINUTES, and works only on GETs of the routes the
 * manifest marks `ticket: true` — never on anything else.
 */

const { sign, open } = require('./secret');

const TICKET_MINUTES = 30;

/** @returns {Promise<{ ticket: string, expiresAt: string }>} */
async function mint(email, sessionExpiresAt) {
  let exp = Math.floor(Date.now() / 1000) + TICKET_MINUTES * 60;
  if (sessionExpiresAt) exp = Math.min(exp, Math.floor(new Date(sessionExpiresAt).getTime() / 1000));
  return { ticket: await sign('tkt', { e: email, exp }), expiresAt: new Date(exp * 1000).toISOString() };
}

/** { email } or null. */
async function verify(ticket) {
  const p = await open('tkt', ticket);
  return p && typeof p.exp === 'number' && typeof p.e === 'string' ? { email: p.e } : null;
}

module.exports = { mint, verify };

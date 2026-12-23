/**
 * What the Builder MCP says about its own door: the page without a personal
 * link, the page of a link that no longer works, the notice on the old
 * address while it still answers, and the headers every MCP answer carries.
 *
 * Written for an AI assistant that will relay it to a person who is not a
 * developer. No agent data here.
 */

const settings = require('./settings');
const environments = require('../builder/environments');

/** Nothing about a page whose address holds a key may be kept or passed on. */
function headers(res) {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Robots-Tag', 'noindex, nofollow');
}

function appOf(req) {
  const proto = String(req.get('x-forwarded-proto') || req.protocol).split(',')[0].trim();
  const here = environments.currentEnvironment(`${proto}://${req.get('x-forwarded-host') || req.get('host')}`);
  return here ? here.app : 'https://lybi.ai';
}

const howTo = app => `How to get one (about a minute):

1. Open the Builder: ${app}/builder
2. Sign in with the Lybi Google account (the address that ends in @lybi.ai).
3. At the top of the page, press "My AI link".
4. Next to "Already in the middle of a chat?", press "Copy message".
5. Paste it into this chat. From then on the assistant works with the link.

The link is personal: it acts in that person's name. It should not be shared.`;

function needsLink(req) {
  return `# Lybi Builder — a personal link is needed

This address no longer shows agents by itself. Each person at Lybi has their
own link, and the assistant reads and changes agents through that link.

Tell the person this, in their language:

${howTo(appOf(req))}

Assistant: there is nothing else to fetch here. Ask for the personal link and
start from it. Do not guess addresses.
`;
}

function deadLink(req) {
  return `# Lybi Builder — this link does not work any more

It was replaced or turned off, or it is incomplete, or its owner has not
signed in to the Builder for a while.

Tell the person this, in their language:

${howTo(appOf(req))}

Assistant: do not keep trying this link. Ask for the current one.
`;
}

const day = d => d.toISOString().slice(0, 10);

/**
 * On the old address, while it still answers: a notice on top of the pages
 * every assistant starts from (the entry page and the agent list).
 */
function announceSwitch(req, res) {
  if (!/^\/builder\/mcp(?:\/agents)?\/?$/i.test(req.path)) return;
  const on = settings.enforcing();
  const until = settings.mcpOpenUntil();
  res.locals.mcpNotice = `> **This address is being replaced by a personal link.** ${on
    ? `It is now read-only — changes are refused${until ? ` — and it stops answering on ${day(until)}` : ''}.`
    : 'It still works for now, and will stop working soon.'}
> Before anything else, tell the person this, in their language:
>
${howTo(appOf(req)).split('\n').map(l => `> ${l}`.trimEnd()).join('\n')}

---

`;
}

/** On the entry page of a personal link. */
const PERSONAL_NOTE = `## The address of this page is personal

It belongs to the person who gave it to you, and everything you do through it
is recorded in their name. Treat it like a password:

- Use it only to call these addresses. Every address printed on these pages
  already carries it — follow them as they are.
- Never write it, or any address that contains it, into an agent, a task, a
  comment, a knowledge note, a file, a commit or a message to anyone else.
  When you must mention it, say "your personal Lybi link". A save that
  contains it is refused.
- Where a call below asks for the person's name ("name", "by", "opener"), the
  name of the link's owner is used, whatever is sent.
- Another environment has its own link: this one opens this environment only.

`;

module.exports = { headers, needsLink, deadLink, announceSwitch, PERSONAL_NOTE };

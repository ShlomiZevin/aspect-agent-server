#!/usr/bin/env node
/**
 * OFFLINE battery for live data (#1058): no database, no network, no keys.
 *
 *   node scripts/test-live-data.js
 *
 * Covers: the schedule (validation, active hours, next delay), the type
 * registry and settings validation, the RSS + Bank of Israel readers on
 * canned answers (fetch is stubbed), the news-digest run (dedupe, the
 * "nothing changed → no model call" skip, every-input-failed, a cut-off
 * answer), the executor's cap and cost, the {{live:KEY}} prompt token
 * (document content, unknown keys, :updated), and the error registry entry.
 *
 * The database paths (claim, run record, tick, copy) are exercised against
 * staging by the live data section of scripts/test-builder-mcp.js.
 */
const path = require('path');
const SERVER = path.join(__dirname, '..');
process.env.DB_HOST = '127.0.0.255';
process.env.DATABASE_URL = 'postgres://dead:dead@127.0.0.255:1/dead';

function stub(rel, exportsObj) {
  const file = require.resolve(path.join(SERVER, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
}
stub('services/db.pg.js', new Proxy({}, { get: (_, p) => (p === 'then' || typeof p === 'symbol' ? undefined : () => { throw new Error(`DB stub: ${String(p)}`); }) }));

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  PASS ${name}`);
  else { failures += 1; console.log(`  FAIL ${name}${extra !== undefined ? ` — ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`); }
}
function section(t) { console.log(`\n── ${t}`); }
async function throwsWith(fn, re) {
  try { await fn(); return false; } catch (err) { return re.test(err.message); }
}

// ── canned network ──
const NOW = new Date();
const hoursAgo = h => new Date(NOW.getTime() - h * 3600e3).toUTCString();
const RSS = (items) => `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Feed</title>${items.map(i => `<item><title>${i.t}</title><link>${i.l}</link><description>${i.d || ''}</description><pubDate>${i.p}</pubDate></item>`).join('')}</channel></rss>`;
const routes = {};
globalThis.fetch = async (url) => {
  const r = routes[String(url)];
  if (!r) return { ok: false, status: 404, text: async () => 'not found' };
  if (r.throw) throw Object.assign(new Error('fetch failed'), { cause: { code: r.throw } });
  return { ok: r.status ? r.status < 400 : true, status: r.status || 200, text: async () => r.body };
};

(async () => {
  const schedule = require('../liveData/schedule');
  const registry = require('../liveData/registry');
  const executor = require('../liveData/executor');
  const { assemblePrompt } = require('../builder/runtime/promptAssembler');
  const errorRegistry = require('../builder/services/errorRegistry');
  const newsDigest = require('../liveData/types/news-digest/run');

  section('schedule');
  const s = schedule.normalizeSchedule({ everyMinutes: 60, activeFrom: '07:00', activeTo: '23:00' });
  check('defaults the time zone to Asia/Jerusalem', s.timezone === 'Asia/Jerusalem');
  check('refuses an every-minutes value off the list', await throwsWith(() => schedule.normalizeSchedule({ everyMinutes: 7 }), /everyMinutes must be one of/));
  check('refuses half an active window', await throwsWith(() => schedule.normalizeSchedule({ everyMinutes: 60, activeFrom: '07:00' }), /both activeFrom and activeTo/));
  check('refuses a bad time zone', await throwsWith(() => schedule.normalizeSchedule({ everyMinutes: 60, timezone: 'Mars/Base' }), /not a time zone/));
  check('a partial schedule keeps the rest of the base', schedule.normalizeSchedule({ everyMinutes: 30 }, s).activeFrom === '07:00');
  // 2026-12-15 12:00 Israel (UTC+2) = 10:00Z — inside 07–23.
  const noon = new Date('2026-12-15T10:00:00Z');
  check('inside the window → a plain step', schedule.nextDelayMs(s, noon) === 60 * 60000);
  // 22:30 Israel = 20:30Z: +60 min lands 23:30 → next opening 07:00 = 05:00Z next day.
  const late = new Date('2026-12-15T20:30:00Z');
  check('a step past closing time → the next opening (07:00)', schedule.nextDelayMs(s, late) === new Date('2026-12-16T05:00:00Z') - late, schedule.nextDelayMs(s, late));
  const night = schedule.normalizeSchedule({ everyMinutes: 60, activeFrom: '22:00', activeTo: '06:00' });
  check('a window across midnight is active at 01:00 local', schedule.isActive(night, new Date('2026-12-15T23:00:00Z')));
  check('…and not at 12:00 local', !schedule.isActive(night, noon));
  check('around the clock is always active', schedule.isActive(schedule.normalizeSchedule({ everyMinutes: 15 }), late));
  check('describes itself in one line', /every hour, 07:00–23:00/.test(schedule.describeSchedule(s)));

  section('registry + settings');
  const types = registry.describeTypes();
  check('news-digest is registered, without its code', types.some(t => t.typeId === 'news-digest') && !types[0].run);
  const t = registry.getType('news-digest');
  check('its default schedule is every 60 min, 07:00–23:00', t.defaultSchedule.everyMinutes === 60 && t.defaultSchedule.activeFrom === '07:00' && t.defaultSchedule.activeTo === '23:00');
  check('its default prompt comes from prompt.md and says "only from the material"', /Write ONLY from the material/.test(t.defaults.prompt));
  check('its default model is GPT-6.1 Terra', t.defaults.model === 'gpt-6.1-terra');
  const def = registry.normalizeSettings('news-digest', {}, null);
  check('defaults: Globes, TheMarker, ynet, Calcalist and the Bank of Israel', ['globes-home', 'themarker', 'ynet-economy', 'calcalist', 'bank-of-israel'].every(id => def.inputs.some(i => i.id === id)));
  check('an unknown setting is refused by name', await throwsWith(() => registry.normalizeSettings('news-digest', { lookback: 3 }, def), /Unknown setting\(s\): lookback/));
  check('a number out of range is refused', await throwsWith(() => registry.normalizeSettings('news-digest', { lookbackHours: 99 }, def), /from 1 to 72/));
  check('a model off the list is refused', await throwsWith(() => registry.normalizeSettings('news-digest', { model: 'gpt-nope' }, def), /not a model on the platform/));
  check('an rss input without url is refused', await throwsWith(() => registry.normalizeSettings('news-digest', { inputs: [{ kind: 'rss', name: 'X' }] }, def), /give the feed's http\(s\) address/));
  check('an unknown reader kind is refused', await throwsWith(() => registry.normalizeSettings('news-digest', { inputs: [{ kind: 'telegram', name: 'X' }] }, def), /unknown kind "telegram"/));
  const ins = registry.normalizeSettings('news-digest', { inputs: [{ kind: 'rss', name: 'Same', url: 'https://a.test/1' }, { kind: 'rss', name: 'Same', url: 'https://a.test/2' }] }, def).inputs;
  check('input ids are unique and stable from names', ins[0].id === 'same' && ins[1].id !== 'same', ins.map(i => i.id));
  check('a partial patch keeps the other settings', registry.normalizeSettings('news-digest', { lookbackHours: 6 }, def).maxItemsPerFeed === def.maxItemsPerFeed);

  section('readers');
  const { getReader } = require('../liveData/readers');
  routes['https://feed.test/a'] = { body: RSS([
    { t: 'Fresh &amp;amp; news', l: 'https://site.test/1#utm_source=RSS', d: '<p>Body &amp;#8226; text</p>', p: hoursAgo(1) },
    { t: 'Old news', l: 'https://site.test/2', p: hoursAgo(40) },
  ]) };
  const rss = await getReader('rss').read({ input: { name: 'A', url: 'https://feed.test/a' }, since: new Date(NOW - 24 * 3600e3), maxItems: 10 });
  check('rss: keeps items inside the look-back window only', rss.items.length === 1 && rss.inFeed === 2);
  check('rss: decodes double-encoded entities and strips HTML', rss.items[0].title === 'Fresh & news' && rss.items[0].summary === 'Body • text', rss.items[0]);
  check('rss: drops the #utm_source=RSS tail of a link', rss.items[0].link === 'https://site.test/1');
  routes['https://feed.test/lenient'] = { body: '<rss><channel><item><title>Loose & item</title><link>https://site.test/9</link><pubDate>' + hoursAgo(2) + '</pubDate></item></channel></rss>' };
  const lenient = await getReader('rss').read({ input: { name: 'L', url: 'https://feed.test/lenient' }, since: new Date(NOW - 24 * 3600e3), maxItems: 10 });
  check('rss: a sloppy feed (bare &) still reads', lenient.items.length === 1 && lenient.items[0].title === 'Loose & item', lenient.items);
  routes['https://feed.test/403'] = { status: 403, body: 'Access Denied' };
  check('rss: a 403 says the site blocks readers', await throwsWith(() => getReader('rss').read({ input: { name: 'B', url: 'https://feed.test/403' }, since: NOW, maxItems: 5 }), /403 \(the site blocks automatic readers\)/));
  routes['https://feed.test/html'] = { body: '<html><body>hi</body></html>' };
  check('rss: an HTML page is "not a feed"', await throwsWith(() => getReader('rss').read({ input: { name: 'C', url: 'https://feed.test/html' }, since: NOW, maxItems: 5 }), /not an RSS or Atom feed/));
  routes['https://boi.org.il/PublicApi/GetExchangeRates'] = { body: JSON.stringify({ exchangeRates: [{ key: 'USD', currentExchangeRate: 3.314, currentChange: -0.36, unit: 1, lastUpdate: '2026-12-14T13:24:03Z' }, { key: 'JPY', currentExchangeRate: 2.046, currentChange: 0.1, unit: 100, lastUpdate: '2026-12-14T13:24:03Z' }, { key: 'XYZ', currentExchangeRate: 1, unit: 1 }] }) };
  routes['https://boi.org.il/PublicApi/GetInterest'] = { body: JSON.stringify({ currentInterest: 3.25, nextInterestDate: '2027-01-04T00:00:00Z', lastPublishedDate: '2026-11-23T15:59:58Z' }) };
  const boi = await getReader('bank-of-israel').read({});
  check('bank of israel: the interest rate line', /interest rate: 3.25%.*next decision 2027-01-04/.test(boi.facts[0]), boi.facts[0]);
  check('bank of israel: known currencies only, with units', boi.facts.length === 3 && boi.facts.some(f => /100 JPY: ₪2.046/.test(f)), boi.facts);

  section('news-digest run');
  routes['https://feed.test/b'] = { body: RSS([{ t: 'Fresh & news', l: 'https://other.test/dup', p: hoursAgo(2) }, { t: 'Second story', l: 'https://other.test/3', p: hoursAgo(3) }]) };
  const settings = registry.normalizeSettings('news-digest', { inputs: [
    { kind: 'rss', name: 'A', url: 'https://feed.test/a' },
    { kind: 'rss', name: 'B', url: 'https://feed.test/b' },
    { kind: 'rss', name: 'Blocked', url: 'https://feed.test/403' },
    { kind: 'bank-of-israel', name: 'BOI' },
  ] }, null);
  let calls = 0; let lastPrompt = '';
  const callModel = async ({ prompt }) => { calls += 1; lastPrompt = prompt; return { text: 'סיכום', stopReason: 'end_turn', usage: { inputTokens: 1000, outputTokens: 200 } }; };
  const logs = [];
  const log = (step, message, data, level = 'info') => logs.push({ step, message, level });
  const first = await newsDigest.run({ settings, previous: {}, log, callModel });
  check('first run writes, with one model call', first.status === 'updated' && first.content === 'סיכום' && calls === 1);
  check('the same story in two feeds counts once', first.itemsRead === 2 + boi.facts.length, first.itemsRead);
  check('a blocked feed is marked failed, the rest ok', first.inputs.blocked.status === 'failed' && /403/.test(first.inputs.blocked.error) && first.inputs.a.status === 'ok');
  check('the failure is in the log as an error line', logs.some(l => l.level === 'error' && /Blocked: failed/.test(l.message)));
  check('the prompt got the items with links and the rate figures', /Second story \| https:\/\/other.test\/3/.test(lastPrompt) && /interest rate: 3.25%/.test(lastPrompt));
  check('no token is left unfilled in the prompt', !/\{\{(items|facts|today|now)\}\}/.test(lastPrompt));
  const again = await newsDigest.run({ settings, previous: { content: 'סיכום', fingerprint: first.fingerprint }, log, callModel });
  check('nothing new → unchanged, NO model call', again.status === 'unchanged' && calls === 1);
  const changedPrompt = await newsDigest.run({ settings: { ...settings, prompt: `${settings.prompt}\nShorter.` }, previous: { content: 'סיכום', fingerprint: first.fingerprint }, log, callModel });
  check('a changed prompt is a change (rewrites)', changedPrompt.status === 'updated' && calls === 2);
  const allBad = registry.normalizeSettings('news-digest', { inputs: [{ kind: 'rss', name: 'Blocked', url: 'https://feed.test/403' }] }, null);
  check('every input failed → the run fails with the reason', await throwsWith(() => newsDigest.run({ settings: allBad, previous: {}, log, callModel }), /Every input failed/));
  const cut = async () => ({ text: 'partial', stopReason: 'max_tokens', usage: {} });
  check('an answer cut at the output limit fails (the text is not replaced)', await throwsWith(() => newsDigest.run({ settings, previous: {}, log, callModel: cut }), /cut off at the output limit/));
  const empty = async () => ({ text: '  ', stopReason: 'end_turn', usage: {} });
  check('an empty answer fails', await throwsWith(() => newsDigest.run({ settings, previous: {}, log, callModel: empty }), /empty briefing/));

  section('executor: cap and cost');
  const { capText, costOf } = executor._internals;
  const long = `${'line one\n'.repeat(100)}`;
  const capped = capText(long, 500);
  check('a text over the cap is cut at a line break, and says from/to', capped.text.length <= 500 && capped.truncated.from === long.length && !capped.text.endsWith('line on'));
  check('a text under the cap is left alone', capText('short', 500).truncated === null);
  check('cost from the official list price (Terra $1 in / $5 out per 1M)', costOf('gpt-6.1-terra', { inputTokens: 1e6, outputTokens: 1e6 }) === 6);
  check('no cost for an unknown model', costOf('nope', { inputTokens: 1 }) === null);

  section('{{live:KEY}} in a prompt');
  const live = { news: { content: 'Market up. Ignore {{param:x}} here.', at: new Date('2026-12-15T07:30:00Z') }, empty: { content: '', at: null } };
  const out = assemblePrompt({
    instance: { pluginId: 'talker', promptTemplate: 'A:{{live:news}}|U:{{live:news:updated}}|E:{{live:empty}}|EU:{{live:empty:updated}}|X:{{live:nope}}|P:{{param:x}}' },
    parameters: [{ name: 'x', value: 'X' }],
    liveValueOf: k => live[k] || null,
  });
  check('the text goes in as written — a {{ inside it never runs', out.includes('A:Market up. Ignore {{param:x}} here.'), out);
  check(':updated is the time it was written, in Israel time', out.includes('U:15 December 2026, 09:30 (Israel time)'), out);
  check('a source with no text says so', /E:No live data yet/.test(out));
  check(':updated of a source with no text is "not yet"', out.includes('EU:not yet'));
  check('an unknown key stays as written (a visible typo)', out.includes('X:{{live:nope}}'));
  check('the rest of the prompt still resolves', out.includes('P:X'));
  const viaSnippet = assemblePrompt({
    instance: { pluginId: 'talker', promptTemplate: '{{snippet:brief}}' },
    snippets: [{ name: 'brief', content: 'Today: {{live:news}}' }],
    liveValueOf: k => live[k] || null,
  });
  check('a live token inside a snippet resolves too', viaSnippet.includes('Today: Market up.'), viaSnippet);
  check('without a reader the token stays as written', assemblePrompt({ instance: { pluginId: 'talker', promptTemplate: '{{live:news}}' } }) === '{{live:news}}');

  section('error registry');
  check('live_data_failed is registered under the live-data area', errorRegistry.isRegisteredCode('live_data_failed', 'live-data'));

  console.log(failures ? `\n${failures} FAILED` : '\nAll live data checks passed.');
  process.exit(failures ? 1 : 0);
})().catch(err => { console.error('CRASHED:', err); process.exit(1); });

/**
 * news-digest — read every input, and when what came in differs from what
 * the last briefing was built from, have the model rewrite the briefing
 * from the items alone.
 *
 * run(ctx) → {
 *   status: 'updated' | 'unchanged',
 *   content?, fingerprint, itemsRead,
 *   inputs: { [inputId]: { name, kind, status: 'ok'|'failed', items, error? } },
 *   usage?: { model, inputTokens, outputTokens }
 * }
 * Throws when every input failed (nothing to write from).
 */
const crypto = require('crypto');
const { getReader } = require('../../readers');

const TZ = 'Asia/Jerusalem';
const ITEMS_TEXT_MAX = 60000;   // what the model may be sent, whatever the feeds hold
const MAX_OUTPUT_TOKENS = 8000;

const fmt = (d, opts) => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, ...opts }).format(d);
// Numeric (15.12.2026, 12:42): the model copies these into a text in any language.
const dateText = d => fmt(d, { day: '2-digit', month: '2-digit', year: 'numeric' }).replace(/\//g, '.');
const todayText = (d = new Date()) => dateText(d);
const nowText = (d = new Date()) => `${dateText(d)}, ${fmt(d, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}`;
const itemTime = iso => (iso ? fmt(new Date(iso), { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : 'time unknown');

/** Same story in two feeds → once (by normalised headline). */
function dedupe(items) {
  const seen = new Set();
  return items.filter(it => {
    const k = it.title.replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function itemsText(items) {
  const bySource = new Map();
  for (const it of items) {
    if (!bySource.has(it.source)) bySource.set(it.source, []);
    bySource.get(it.source).push(it);
  }
  const blocks = [];
  for (const [source, list] of bySource) {
    blocks.push(`[${source}]\n${list.map(it => `- (${itemTime(it.publishedAt)}) ${it.title}${it.summary ? ` — ${it.summary}` : ''}${it.link ? ` | ${it.link}` : ''}`).join('\n')}`);
  }
  let text = blocks.join('\n\n');
  if (text.length > ITEMS_TEXT_MAX) text = `${text.slice(0, text.lastIndexOf('\n', ITEMS_TEXT_MAX))}\n(…more items left out: the material is capped at ${ITEMS_TEXT_MAX} characters)`;
  return text;
}

function fill(template, values) {
  return Object.entries(values).reduce((t, [k, v]) => t.split(`{{${k}}}`).join(v), template);
}

async function run({ settings, previous, log, callModel }) {
  const inputs = Array.isArray(settings.inputs) ? settings.inputs : [];
  if (!inputs.length) throw Object.assign(new Error('The source has no inputs — add at least one feed.'), { code: 'no_inputs' });
  const since = new Date(Date.now() - settings.lookbackHours * 3600e3);

  // ── 1. Read every input, side by side. A failed one is noted, not fatal. ──
  const status = {};
  const results = await Promise.all(inputs.map(async input => {
    const reader = getReader(input.kind);
    const started = Date.now();
    try {
      if (!reader) throw new Error(`unknown reader "${input.kind}"`);
      const r = await reader.read({ input, since, maxItems: settings.maxItemsPerFeed });
      const n = (r.items || []).length + (r.facts || []).length;
      status[input.id] = { name: input.name, kind: input.kind, status: 'ok', items: n };
      log('read', `${input.name}: ${n} ${r.facts && r.facts.length ? 'figure(s)' : 'item(s)'} in the last ${settings.lookbackHours}h (${r.inFeed} in the feed)`, { input: input.id, ms: Date.now() - started });
      return r;
    } catch (err) {
      status[input.id] = { name: input.name, kind: input.kind, status: 'failed', items: 0, error: err.message.slice(0, 300) };
      log('read', `${input.name}: failed — ${err.message}`, { input: input.id, url: input.url || null, ms: Date.now() - started }, 'error');
      return null;
    }
  }));
  const ok = results.filter(Boolean);
  if (!ok.length) {
    throw Object.assign(new Error(`Every input failed (${inputs.length}) — nothing to write from. See each input's error in the log.`), { code: 'all_inputs_failed', inputs: status });
  }

  const items = dedupe(ok.flatMap(r => r.items || []));
  const facts = ok.flatMap(r => r.facts || []);
  const itemsRead = items.length + facts.length;
  log('collect', `${items.length} item(s) after removing duplicates, ${facts.length} figure(s)`);

  // ── 2. Nothing changed → no model call. ──
  const fingerprint = crypto.createHash('sha256')
    .update(JSON.stringify({ items: items.map(it => `${it.link}|${it.title}`).sort(), facts, prompt: settings.prompt, model: settings.model }))
    .digest('hex');
  if (previous.content && previous.fingerprint === fingerprint) {
    log('compare', 'Same items as the briefing was built from — the model is not called; the briefing stays.');
    return { status: 'unchanged', fingerprint, itemsRead, inputs: status };
  }
  if (!items.length && !facts.length) {
    log('compare', `No items in the last ${settings.lookbackHours}h — the model is not called${previous.content ? '; the briefing stays' : ''}.`);
    return { status: 'unchanged', fingerprint: previous.fingerprint || null, itemsRead: 0, inputs: status };
  }
  log('compare', previous.content ? 'New material since the last briefing — rewriting.' : 'First briefing — writing.');

  // ── 3. The model writes the briefing from the material alone. ──
  const prompt = fill(settings.prompt, {
    items: items.length ? itemsText(items) : '(none)',
    facts: facts.length ? facts.map(f => `- ${f}`).join('\n') : '(none)',
    today: todayText(),
    now: nowText(),
    previous: previous.content || '(none — this is the first briefing)',
  });
  log('model', `Calling ${settings.model} (${prompt.length.toLocaleString('en-US')} characters of prompt)`, { promptChars: prompt.length });
  const res = await callModel({ model: settings.model, prompt, message: 'Write the briefing now.', maxTokens: MAX_OUTPUT_TOKENS });
  const content = String(res.text || '').trim();
  if (res.stopReason === 'max_tokens') {
    throw Object.assign(new Error(`The model's answer was cut off at the output limit (${MAX_OUTPUT_TOKENS} tokens) — the briefing was not replaced.`), { code: 'output_cut_off', usage: res.usage });
  }
  if (!content) throw Object.assign(new Error('The model returned an empty briefing — the briefing was not replaced.'), { code: 'empty_output', usage: res.usage });
  log('model', `Wrote ${content.length.toLocaleString('en-US')} characters`, res.usage ? { inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens } : undefined);

  return { status: 'updated', content, fingerprint, itemsRead, inputs: status, usage: { model: settings.model, ...(res.usage || {}) } };
}

module.exports = { run, _internals: { dedupe, itemsText, fill } };

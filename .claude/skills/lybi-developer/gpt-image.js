#!/usr/bin/env node
/**
 * Images for Lybi, straight from OpenAI on Lybi's own key (Shlomi, 2026-12-01: Leonardo is gone, only GPT).
 * GPT Image 2.6: flare | sunburst. LOW by default.
 *
 *   node gpt-image.js <prompt.txt> <out.jpg|png|webp> [flare|sunburst] [LOW|MEDIUM|HIGH] [WxH] [--ref image.png ...]
 *
 * --ref: pictures the model works from (a brand cue, a person, an earlier draft).
 */
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', '..', '..', '.env.production.staging');
const PRICE = { text: 5, image: 8, out: 30 }; // USD per 1M tokens, OpenAI list price 2026-12-01

async function main() {
  const refs = [];
  const args = [];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--ref') refs.push(argv[++i]);
    else args.push(argv[i]);
  }
  const [promptFile, out, look = 'flare', quality = 'LOW', size = '1536x1024'] = args;
  if (!promptFile || !out) throw new Error('Use: gpt-image.js <prompt.txt> <out.jpg> [flare|sunburst] [LOW|MEDIUM|HIGH] [WxH] [--ref image.png]');
  if (look !== 'flare' && look !== 'sunburst') throw new Error('The look is flare or sunburst');
  const format = { '.jpg': 'jpeg', '.jpeg': 'jpeg', '.png': 'png', '.webp': 'webp' }[path.extname(out).toLowerCase()];
  if (!format) throw new Error('The file must be .jpg, .png or .webp');
  const line = fs.readFileSync(FILE, 'utf8').match(/^OPENAI_API_KEY=(.+)$/m);
  if (!line) throw new Error("Lybi's OpenAI key is missing in .env.production.staging. Stopping: no other key may be used.");
  const headers = { Authorization: `Bearer ${line[1].trim().replace(/^(["'])(.*)\1$/, '$2')}` };
  const body = { model: `gpt-image-2.6-${look}`, prompt: fs.readFileSync(promptFile, 'utf8').trim(), quality: quality.toLowerCase(), size, output_format: format };

  let res;
  if (refs.length) {
    const form = new FormData();
    for (const [k, v] of Object.entries(body)) form.append(k, v);
    for (const r of refs) {
      const type = { '.png': 'image/png', '.webp': 'image/webp' }[path.extname(r).toLowerCase()] || 'image/jpeg';
      form.append('image[]', new Blob([fs.readFileSync(r)], { type }), path.basename(r));
    }
    res = await fetch('https://api.openai.com/v1/images/edits', { method: 'POST', headers, body: form });
  } else {
    res = await fetch('https://api.openai.com/v1/images/generations', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }
  const d = await res.json();
  if (!res.ok) throw new Error(`OpenAI refused (${res.status}): ${JSON.stringify(d.error || d).slice(0, 400)}`);
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, Buffer.from(d.data[0].b64_json, 'base64'));
  const u = d.usage || {};
  const t = u.input_tokens_details || {};
  const usd = ((t.text_tokens ?? u.input_tokens ?? 0) * PRICE.text + (t.image_tokens || 0) * PRICE.image + (u.output_tokens || 0) * PRICE.out) / 1e6;
  console.log(`OK -> ${out}  ${(fs.statSync(out).size / 1024).toFixed(0)} kB  ${d.size || size}  about $${usd.toFixed(3)}`);
}
main().catch(e => { console.error(e.message); process.exit(1); });

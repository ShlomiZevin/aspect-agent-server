/**
 * Live source types — one folder each under liveData/types/<typeId>/:
 *
 *   type.json   what it is (displayName, purpose, guide), its default
 *               schedule and cap, its default settings, and `settings[]` —
 *               the fields the Builder's form and the MCP show. Field kinds:
 *               inputs | number | model | prompt | text
 *   prompt.md   optional: the default `prompt` setting
 *   run.js      run(ctx) → see liveData/executor.js
 *
 * A new type = a new folder. Nothing else in the platform changes.
 */
const fs = require('fs');
const path = require('path');
const modelsService = require('../services/models.service');
const { getReader, readerIds } = require('./readers');

class SettingsError extends Error {
  constructor(message) { super(message); this.name = 'SettingsError'; this.status = 400; this.code = 'bad_settings'; }
}

const TYPES_DIR = path.join(__dirname, 'types');
let cache = null;

function load() {
  if (cache) return cache;
  cache = new Map();
  for (const dir of fs.readdirSync(TYPES_DIR)) {
    const folder = path.join(TYPES_DIR, dir);
    if (!fs.statSync(folder).isDirectory()) continue;
    const def = JSON.parse(fs.readFileSync(path.join(folder, 'type.json'), 'utf8'));
    const promptFile = path.join(folder, 'prompt.md');
    if (fs.existsSync(promptFile)) def.defaults = { ...def.defaults, prompt: fs.readFileSync(promptFile, 'utf8').replace(/\r\n/g, '\n').trim() };
    def.run = require(path.join(folder, 'run.js')).run;
    cache.set(def.typeId, def);
  }
  return cache;
}

function getType(typeId) {
  return load().get(typeId) || null;
}

/** The registry for screens and the MCP (no code). */
function describeTypes() {
  return [...load().values()].map(({ run, ...def }) => def);
}

const slugId = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

function checkInputs(list) {
  if (!Array.isArray(list)) throw new SettingsError('inputs must be a list of { kind, name, url? }.');
  if (list.length > 30) throw new SettingsError('At most 30 inputs per source.');
  const ids = new Set();
  return list.map((raw, i) => {
    if (!raw || typeof raw !== 'object') throw new SettingsError(`inputs[${i}] must be an object { kind, name, url? }.`);
    const kind = String(raw.kind || 'rss');
    const reader = getReader(kind);
    if (!reader) throw new SettingsError(`inputs[${i}]: unknown kind "${kind}". The kinds are ${readerIds().join(', ')}.`);
    const name = String(raw.name || '').trim().slice(0, 80);
    if (!name) throw new SettingsError(`inputs[${i}] has no name.`);
    const url = raw.url ? String(raw.url).trim() : '';
    if (reader.needsUrl && !/^https?:\/\/\S+$/i.test(url)) throw new SettingsError(`inputs[${i}] (${name}): give the feed's http(s) address in url.`);
    let id = slugId(raw.id) || slugId(name) || `input-${i + 1}`;
    while (ids.has(id)) id = `${id}-${i + 1}`;
    ids.add(id);
    return { id, kind, name, ...(reader.needsUrl ? { url } : {}) };
  });
}

/**
 * Settings from input, laid over `base` (the current settings, or the
 * type's defaults on create), checked field by field. Unknown keys are
 * refused, so a typo is never silently ignored.
 */
function normalizeSettings(typeId, input, base) {
  const type = getType(typeId);
  if (!type) throw new SettingsError(`Unknown type "${typeId}". The types are ${[...load().keys()].join(', ')}.`);
  const fields = new Map(type.settings.map(f => [f.key, f]));
  const patch = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const unknown = Object.keys(patch).filter(k => !fields.has(k));
  if (unknown.length) throw new SettingsError(`Unknown setting(s): ${unknown.join(', ')}. This type's settings are ${[...fields.keys()].join(', ')}.`);
  const out = { ...type.defaults, ...(base || {}) };
  for (const [key, value] of Object.entries(patch)) {
    const f = fields.get(key);
    if (f.kind === 'inputs') out[key] = checkInputs(value);
    else if (f.kind === 'number') {
      const n = Number(value);
      if (!Number.isInteger(n) || n < f.min || n > f.max) throw new SettingsError(`${key} must be a whole number from ${f.min} to ${f.max}.`);
      out[key] = n;
    } else if (f.kind === 'model') {
      const id = String(value || '');
      if (!modelsService.getModel(id)) throw new SettingsError(`${key}: "${id}" is not a model on the platform's list (GET /api/models).`);
      if (/-pro\b/i.test(id)) throw new SettingsError(`${key}: Pro models are not used here — pick a medium model such as gpt-6.1-terra.`);
      out[key] = id;
    } else if (f.kind === 'prompt' || f.kind === 'text') {
      const t = String(value ?? '').replace(/\r\n/g, '\n');
      if (!t.trim()) throw new SettingsError(`${key} cannot be empty.`);
      if (t.length > 20000) throw new SettingsError(`${key} is too long (max 20,000 characters).`);
      out[key] = t;
    }
  }
  if (Array.isArray(out.inputs)) out.inputs = checkInputs(out.inputs);
  return out;
}

module.exports = { getType, describeTypes, normalizeSettings, SettingsError, _reset: () => { cache = null; } };

#!/usr/bin/env node
/**
 * Agents share the engine and nothing more (Shlomi, 2026-12-17): every word,
 * rule, example and term of a client lives in that client's own files. This
 * guards the SQL generator, the engine every data agent's questions go through.
 *
 *   node scripts/test-agent-isolation.js
 *
 * Offline: builds each schema's system prompt from the code (no model, no
 * database) and checks
 *   1. the shared prompt — what any schema gets apart from its own parts —
 *      names no client and no client's domain;
 *   2. a schema's prompt is the shared prompt plus ITS OWN rules and dataset
 *      manifest, nothing else;
 *   3. one client's rules do not name another client.
 * Exits 1 on any failure.
 *
 * Found by the review that wrote this: a "key anti-patterns" list of Zer4U's
 * own tables sat in the shared prompt of every schema with a slow query.
 */

const gen = require('../services/sql-generator.service');
const registry = require('../insights/datasets/registry');

let failures = 0;
function ok(cond, msg, detail) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}${!cond && detail !== undefined ? `\n      ${detail}` : ''}`);
  if (!cond) failures++;
}

const SCHEMAS = registry.all().map(d => d.id);
const CLIENT_NAMES = SCHEMAS.flatMap(id => [id, registry.get(id).defaultMeta?.name].filter(Boolean));
// Domains of today's clients; a shared prompt must speak of none of them.
const DOMAIN_WORDS = /\b(flowers?|florist|bouquets?|toys?|shoes?|footwear|sneakers?|grocer(y|ies)|supermarket|deli|apartments?|real[ -]?estate|leads?|clothing|apparel|fashion)\b|פרח|צעצוע|נעל|דירה|דירות|ביגוד/i;

const ANTI = [{ sql: 'SELECT 1 FROM s.t WHERE a = 1 /* sample */', query_type: 'slow', duration_ms: 9000, question: 'sample question' }];
const PLACEHOLDER = '__SCHEMA__';
const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const prompt = schema => gen._buildSystemPrompt(schema, 'SCHEMA DESCRIPTION', ANTI, '');
/** The prompt with the schema's own parts taken out and its name neutralised. */
function sharedPart(schema) {
  let p = prompt(schema);
  for (const own of [gen._getSchemaSpecificRules(schema), gen._buildManifestSection(schema)]) {
    if (own) p = p.split(own).join('');
  }
  return p.replace(new RegExp(escape(schema), 'g'), PLACEHOLDER);
}

// 1. the shared prompt itself
const shared = sharedPart('no_such_client');
const named = CLIENT_NAMES.filter(n => new RegExp(`\\b${escape(n)}\\b`, 'i').test(shared));
ok(named.length === 0, `the shared SQL prompt names no client (${CLIENT_NAMES.length} names checked)`, named.join(', '));
const domain = shared.match(DOMAIN_WORDS);
ok(!domain, 'the shared SQL prompt speaks of no client\'s domain', domain && `"${domain[0]}" near: ${shared.slice(Math.max(0, domain.index - 80), domain.index + 80).replace(/\n/g, ' ')}`);

// ...nor any client's own tables, views or columns (as `snake_case` names in its rules).
const identifiers = new Map();
for (const schema of SCHEMAS) {
  for (const m of gen._getSchemaSpecificRules(schema).matchAll(/`(?:[a-z_${}]*\.)?([a-z][a-z0-9]*_[a-z0-9_]{2,})`/g)) {
    if (!identifiers.has(m[1])) identifiers.set(m[1], schema);
  }
}
const foreign = [...identifiers].filter(([id]) => new RegExp(`\\b${escape(id)}\\b`).test(shared));
ok(foreign.length === 0, `the shared SQL prompt uses none of the clients' own table/column names (${identifiers.size} checked)`,
  foreign.slice(0, 8).map(([id, s]) => `${id} (${s})`).join(', '));

// 2. each schema = shared + its own
for (const schema of SCHEMAS) {
  const mine = sharedPart(schema);
  const same = mine === shared.split('no_such_client').join(PLACEHOLDER);
  let where = '';
  if (!same) {
    const a = shared.split('no_such_client').join(PLACEHOLDER);
    let i = 0; while (i < a.length && a[i] === mine[i]) i++;
    where = `first difference at ${i}: "${mine.slice(i, i + 120).replace(/\n/g, ' ')}"`;
  }
  ok(same, `${schema}: its prompt is the shared prompt plus its own rules and manifest only`, where);
}

// 3. no client's rules name another client
for (const schema of SCHEMAS) {
  const rules = gen._getSchemaSpecificRules(schema);
  const others = SCHEMAS.filter(o => o !== schema && new RegExp(`\\b${escape(o)}\\b`, 'i').test(rules));
  ok(others.length === 0, `${schema}: its rules name no other client`, others.join(', '));
}

// 4. an agent's crews query its own data only — the TechZone demo once carried
//    a "zer4u" crew answering from Zer4U's real data.
const fs = require('fs');
const path = require('path');
const agentsDir = path.join(__dirname, '..', 'agents');
for (const agent of fs.readdirSync(agentsDir)) {
  const crewDir = path.join(agentsDir, agent, 'crew');
  if (!fs.existsSync(crewDir)) continue;
  const reached = new Set();
  for (const file of fs.readdirSync(crewDir).filter(f => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(crewDir, file), 'utf8');
    for (const re of [/\bschema:\s*'([a-z0-9_]+)'/g, /queryByQuestion\(\s*[^,]+,\s*'([a-z0-9_]+)'/g, /services\/db\.([a-z0-9_]+)'/g]) {
      for (const m of src.matchAll(re)) if (SCHEMAS.includes(m[1])) reached.add(m[1]);
    }
  }
  const foreignData = [...reached].filter(s => s !== agent);
  if (reached.size) ok(foreignData.length === 0, `agent "${agent}": its crews reach only its own data`, foreignData.join(', '));
}

console.log(`\n${failures ? `${failures} FAILED` : 'ALL PASSED'}`);
process.exit(failures ? 1 : 0);

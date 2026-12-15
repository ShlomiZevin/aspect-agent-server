/**
 * The Builder MCP's live data pages (#1058) — Markdown text for outside AI
 * assistants. Thin routes in builder/routes/mcpRoute.js call these; the
 * data comes from liveData/service.js like every other screen's.
 */
const service = require('./service');
const registry = require('./registry');
const { describeReaders } = require('./readers');

const when = iso => (iso ? `${iso.replace('T', ' ').slice(0, 16)} UTC` : '—');
const money = n => (n === null || n === undefined ? '—' : `$${Number(n).toFixed(4)}`);
const secs = ms => (ms === null || ms === undefined ? '—' : `${(ms / 1000).toFixed(1)}s`);

function typesPage(base) {
  const types = registry.describeTypes();
  const lines = [
    '# Live data — source types',
    '',
    'A live source brings outside information into an agent on a schedule (news feeds, rates…).',
    'Its latest text reaches the agent through the prompt token `{{live:KEY}}` — put it in any',
    'prompt (a Talker, a persona, a snippet); `{{live:KEY:updated}}` gives when it was written.',
    'Sources are NOT part of the agent body: adding, changing or running one makes no agent version.',
    '',
    `Reader kinds (an input's \`kind\`): ${describeReaders().map(r => `\`${r.id}\` — ${r.label}${r.needsUrl ? ' (needs `url`)' : ''}`).join('; ')}.`,
  ];
  for (const t of types) {
    lines.push('', `## \`${t.typeId}\` — ${t.displayName} ${t.icon || ''}`, '', t.purpose, '');
    lines.push(`Default schedule: every ${t.defaultSchedule.everyMinutes} min${t.defaultSchedule.activeFrom ? `, ${t.defaultSchedule.activeFrom}–${t.defaultSchedule.activeTo} (${t.defaultSchedule.timezone})` : ''}. Default cap: ${t.defaultMaxChars} characters.`);
    lines.push('', '| Setting | Kind | What |', '|---|---|---|');
    for (const f of t.settings) lines.push(`| \`${f.key}\` | ${f.kind}${f.min !== undefined ? ` ${f.min}–${f.max}` : ''} | ${f.help} |`);
    if (t.promptTokens) {
      lines.push('', 'Tokens inside its `prompt` setting:', ...t.promptTokens.map(p => `- \`${p.token}\` — ${p.what}`));
    }
    lines.push('', 'Defaults (what a new source starts with — send only what you change):', '```json', JSON.stringify(t.defaults, null, 2), '```');
  }
  lines.push('', `Schedule: \`{ "everyMinutes": 15|30|60|120|180|360|720|1440, "activeFrom": "HH:MM", "activeTo": "HH:MM", "timezone": "Asia/Jerusalem" }\` — leave both active times out to run around the clock.`);
  lines.push(`See an agent's sources: \`${base}/agents/<slug>/live-data\`.`);
  return lines.join('\n');
}

function inputsLines(src) {
  const inputs = (src.settings && src.settings.inputs) || [];
  return inputs.map(i => {
    const st = src.inputs && src.inputs[i.id];
    const status = !st ? 'not read yet' : st.status === 'ok' ? `ok — ${st.items} item(s) at ${when(st.at)}` : `FAILED at ${when(st.at)}: ${st.error}`;
    return `  - \`${i.id}\` ${i.name} (${i.kind}${i.url ? ` ${i.url}` : ''}) — ${status}`;
  });
}

function sourceSummary(base, slug, s) {
  const last = s.lastRun ? `${s.lastRun.status} at ${when(s.lastRun.startedAt)}${s.lastRun.error ? ` — ${s.lastRun.error}` : ''}` : 'never ran';
  return [
    `## \`${s.key}\` — ${s.name} ${s.enabled ? '(on)' : '(OFF)'}`,
    `- Token: \`${s.token}\` · type ${s.typeId} · ${s.scheduleText} · cap ${s.maxChars} characters`,
    `- Text: ${s.contentChars ? `${s.contentChars} characters, written ${when(s.contentAt)}` : 'none yet'}${s.truncated ? ` — CUT from ${s.truncated.from} to ${s.truncated.to} characters by the cap` : ''}`,
    `- Last run: ${last}${s.running ? ` · RUNNING now (run ${s.running.runId})` : ''}${s.nextRunAt ? ` · next ${when(s.nextRunAt)}` : ''}`,
    '- Inputs:', ...inputsLines(s),
    `- Details, latest text and runs: \`${base}/agents/${slug}/live-data/${s.key}\``,
  ].join('\n');
}

async function agentText(base, slug) {
  const { agent, sources } = await service.listSources(slug, { withContent: false });
  const head = [
    `# Live data of ${agent.name} (\`${agent.slug}\`)`,
    '',
    sources.length
      ? `${sources.length} source(s). The agent reads each one where a prompt says \`{{live:KEY}}\`.`
      : 'No live sources yet.',
  ];
  const body = sources.map(s => sourceSummary(base, agent.slug, s));
  const how = [
    '## Changing live data',
    '',
    `- Add: \`POST ${base}/agents/${agent.slug}/live-data { "typeId": "news-digest", "name": "...", "key"?: "...", "settings"?: {…}, "schedule"?: {…}, "maxChars"?: 6000, "enabled"?: true }\``,
    `- Change: \`POST ${base}/agents/${agent.slug}/live-data/<key> { "name"?, "settings"?, "schedule"?, "maxChars"?, "enabled"? }\` — settings and schedule are partial (only what you send changes; \`inputs\` is replaced whole). The key never changes.`,
    `- Run now: \`POST ${base}/agents/${agent.slug}/live-data/<key>/run {}\` → the run id (a source already running gives its own run's id).`,
    `- Delete: \`POST ${base}/agents/${agent.slug}/live-data/<key>/delete {}\` — ask the person first; its runs go with it.`,
    `- Types, settings and defaults: \`${base}/live-data/types\`.`,
    '',
    'None of this makes an agent version. To USE a source, put `{{live:KEY}}` in a prompt — that IS an agent change (POST the body as usual).',
  ];
  return [...head, '', ...body.flatMap(b => [b, '']), ...how].join('\n');
}

async function sourceText(base, slug, key) {
  const { agent, row } = await service.getSource(slug, key);
  const s = service.sourceOut(row);
  const { runs } = await service.listRuns(agent.slug, { key: s.key, limit: 20 });
  return [
    `# Live source \`${s.key}\` of ${agent.name} (\`${agent.slug}\`)`,
    '',
    sourceSummary(base, agent.slug, s),
    '',
    '## Settings',
    '```json',
    JSON.stringify({ name: s.name, typeId: s.typeId, enabled: s.enabled, maxChars: s.maxChars, schedule: s.schedule, settings: s.settings }, null, 2),
    '```',
    '',
    `## The text the agent gets now (\`${s.token}\`)`,
    '',
    s.content ? s.content : '(none yet — the token renders "No live data yet")',
    '',
    '## Last runs',
    '',
    runs.length ? '| Run | Started | Status | By | Items | Model | Cost | Took |' : 'No runs yet.',
    ...(runs.length ? ['|---|---|---|---|---|---|---|---|'] : []),
    ...runs.map(r => `| \`${r.id}\` | ${when(r.startedAt)} | ${r.status}${r.truncated ? ' (cut)' : ''}${r.error ? ` — ${r.error.slice(0, 80)}` : ''} | ${r.trigger}${r.startedBy && r.trigger !== 'schedule' ? ` (${r.startedBy})` : ''} | ${r.itemsRead ?? '—'} | ${r.model || '—'} | ${money(r.costUsd)} | ${secs(r.durationMs)} |`),
    '',
    `One run's full log and the text it wrote: \`${base}/live-data/runs/<runId>\``,
  ].join('\n');
}

async function runText(base, runId) {
  const r = await service.getRun(runId);
  return [
    `# Live data run \`${r.id}\``,
    '',
    `- Source: \`${r.sourceKey || '(deleted)'}\` ${r.sourceName || ''} of \`${r.agentSlug || r.agentId}\``,
    `- ${r.status}${r.truncated ? ' (the text was cut by the cap)' : ''} · started ${when(r.startedAt)} by ${r.trigger}${r.startedBy ? ` (${r.startedBy})` : ''} · took ${secs(r.durationMs)}`,
    `- Items read: ${r.itemsRead ?? '—'} · model ${r.model || 'not called'} · tokens ${r.inputTokens ?? '—'} in / ${r.outputTokens ?? '—'} out · cost ${money(r.costUsd)}`,
    ...(r.error ? [`- Error (${r.errorCode}): ${r.error}`] : []),
    '',
    '## Log',
    '',
    ...(r.log.length ? r.log.map(l => `- ${l.at.slice(11, 19)} [${l.step}]${l.level !== 'info' ? ` ${l.level.toUpperCase()}` : ''} ${l.message}`) : ['(empty — the run is still going)']),
    '',
    '## The text this run wrote',
    '',
    r.output || '(none — an unchanged or failed run writes nothing; the agent kept its text)',
  ].join('\n');
}

module.exports = { typesPage, agentText, sourceText, runText };

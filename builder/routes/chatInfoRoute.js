/**
 * GET /api/agents/:slug/chat — what a customer's page (/live, /go, the
 * embed) needs to know about an agent before a conversation: its name, its
 * crews' names, whether it can answer, and the PUBLISHED data protection
 * settings for the check in the browser (task #986).
 *
 * It replaced, for those pages, the Builder's own project document — every
 * version of every prompt of the agent (board #1028). Whatever is added here
 * is public: never a prompt, a field, a model or a version.
 *
 *   { slug, name, ready, defaultCrewId, crews: [{ id, name }],
 *     protection: { agentBody, crewBodies },
 *     voice: { record, readAloud } }
 *
 * `protection` has the shape of the page's own source: for each body only
 * its `dataProtection` (and the agent's default crew). The versions are the
 * ones a customer runs: published, else active, else viewing.
 *
 * `voice` (board #1072): which voice buttons the chat shows — the microphone
 * and "Listen" — from the published body's `voice`. Never the voice itself.
 */

const express = require('express');
const db = require('../../services/db.pg');
const { safeError } = require('../../services/safeError');
const voiceSettings = require('../voice');

const router = express.Router();

const AGENT_SQL = `
  SELECT a.id, a.active_version_id,
         act.body->>'name' AS name, act.body->>'defaultCrewId' AS default_crew_id,
         pub.body->'dataProtection' AS protection, pub.body->>'defaultCrewId' AS published_default_crew_id,
         pub.body->'voice' AS voice
    FROM builder_agents a
    LEFT JOIN builder_agent_versions act ON act.id = a.active_version_id
    LEFT JOIN builder_agent_versions pub
           ON pub.id = COALESCE(a.published_version_id, a.active_version_id, a.viewing_version_id)
   WHERE a.slug = $1
   ORDER BY a.updated_at DESC
   LIMIT 1`;

const CREWS_SQL = `
  SELECT c.id, act.body->>'name' AS name, pub.body->'dataProtection' AS protection, pub.id IS NOT NULL AS has_body
    FROM builder_crews c
    LEFT JOIN builder_crew_versions act ON act.id = c.active_version_id
    LEFT JOIN builder_crew_versions pub
           ON pub.id = COALESCE(c.published_version_id, c.active_version_id, c.viewing_version_id)
   WHERE c.agent_id = $1
   ORDER BY c.position NULLS LAST, c.created_at`;

router.get('/:slug/chat', async (req, res) => {
  try {
    const { rows: [a] } = await db.query(AGENT_SQL, [req.params.slug]);
    if (!a) return res.status(404).json({ error: `No agent "${req.params.slug}"`, code: 'no_agent' });
    const { rows: crews } = await db.query(CREWS_SQL, [a.id]);
    const only = p => (p == null ? {} : { dataProtection: p });
    const voice = (await voiceSettings.load()).resolveVoice(a.voice);
    res.json({
      slug: req.params.slug,
      name: a.name || req.params.slug,
      ready: !!a.active_version_id,
      defaultCrewId: a.default_crew_id || null,
      crews: crews.map(c => ({ id: c.id, name: c.name || '' })),
      protection: {
        agentBody: { ...only(a.protection), ...(a.published_default_crew_id ? { defaultCrewId: a.published_default_crew_id } : {}) },
        crewBodies: Object.fromEntries(crews.filter(c => c.has_body).map(c => [c.id, only(c.protection)])),
      },
      voice: { record: voice.record, readAloud: voice.readAloud },
    });
  } catch (err) {
    console.error('[builder] GET chat info failed:', safeError(err));
    res.status(500).json({ error: 'Could not read the agent' });
  }
});

module.exports = router;

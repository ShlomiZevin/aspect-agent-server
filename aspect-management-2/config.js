/**
 * Settings. The original read sign-in modes, its own database URL and its own AI key here;
 * inside the platform those come from the platform (sign-in, pool, provider_config / env keys).
 */
const crypto = require('node:crypto');

const config = {
    /** Signs this tool's session tokens. Own secret if set; otherwise derived from the platform DB password, so no new env var is needed. */
    jwtSecret: process.env.AM2_JWT_SECRET
        || crypto.createHash('sha256').update(`aspect-management-2|${process.env.DB_PASSWORD || ''}|${process.env.DB_NAME || ''}`).digest('hex'),
    ai: {
        // Must be a model listed in services/models.service.js.
        model: process.env.AM2_AI_MODEL || 'claude-sonnet-5-5',
        maxSteps: Number(process.env.AM2_AI_MAX_STEPS || 8),
    },
    /** "Today" can be pinned for demos/tests (YYYY-MM-DD). Israel time. */
    today: () => process.env.AM2_TODAY || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' }),
};

module.exports = { config };

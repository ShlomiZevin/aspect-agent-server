const { Pool } = require('pg');

/**
 * Optimization Job Service
 *
 * Creates and tracks index/optimization jobs triggered by admin.
 * Jobs are executed asynchronously — CREATE INDEX CONCURRENTLY can take minutes.
 */
class OptimizationJobService {
  constructor() {
    // Main app DB (for jobs table)
    this.pool = new Pool({
      host: process.env.DB_HOST,
      port: process.env.DB_PORT,
      database: process.env.DB_NAME,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      max: 5,
    });
    this.pool.on('error', (err) => {
      console.error('[optimization-job.service] Unexpected pool error:', err.message);
    });
  }

  /**
   * List optimization jobs, newest first.
   */
  async listJobs({ agentName, limit = 50, offset = 0 } = {}) {
    const params = [];
    let where = '';

    if (agentName) {
      params.push(agentName);
      where = `WHERE agent_name = $${params.length}`;
    }

    params.push(limit, offset);
    const result = await this.pool.query(
      `SELECT * FROM public.optimization_jobs
       ${where}
       ORDER BY created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return result.rows;
  }

  /**
   * Get a single job by id.
   */
  async getJob(id) {
    const result = await this.pool.query(
      'SELECT * FROM public.optimization_jobs WHERE id = $1',
      [id]
    );
    return result.rows[0] || null;
  }

  /**
   * Create a new optimization job and kick off async execution.
   */
  async createJob({ slowQueryId, agentName, schemaName, jobType = 'create_index', description, sql, createdBy }) {
    if (!sql || !agentName || !schemaName) {
      throw new Error('agentName, schemaName and sql are required');
    }

    if (require('./biData').off()) throw require('./biData').refused();

    // Validate: one index / materialized view / reindex, on this client's schema only
    this._validateJobSQL(sql, schemaName);

    const result = await this.pool.query(
      `INSERT INTO public.optimization_jobs
         (slow_query_id, agent_name, schema_name, job_type, description, sql, status, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7)
       RETURNING *`,
      [slowQueryId ?? null, agentName, schemaName, jobType, description ?? null, sql, createdBy ?? null]
    );

    const job = result.rows[0];
    console.log(`📋 Optimization job #${job.id} created (${jobType}) for ${agentName}`);

    // Fire-and-forget execution
    this._executeJobAsync(job.id).catch(err =>
      console.error(`❌ Job #${job.id} failed async:`, err.message)
    );

    return job;
  }

  // ─── Private ───────────────────────────────────────────────────────────────

  /**
   * A job is ONE index, materialized view or reindex, and it touches only its
   * own client's schema. Checking the first words alone let
   * "CREATE INDEX …; DROP SCHEMA …" through, and a materialized view could copy
   * one client's rows into another's schema (found 2026-12-17).
   */
  _validateJobSQL(sql, schemaName) {
    const schemas = require('../insights/datasets/registry').all().map(d => d.id);
    if (!schemas.includes(schemaName)) throw new Error(`Unknown client schema: ${schemaName}`);
    // Literals, quoted names and comments blanked, so a ';' or a name inside them proves nothing.
    const bare = String(sql).trim().replace(/;\s*$/, '')
      .replace(/'(?:[^']|'')*'/g, "''")
      .replace(/"((?:[^"]|"")*)"/g, (_, name) => (/^[a-z_][a-z0-9_]*$/.test(name) ? name : '""'))
      .replace(/--[^\n]*/g, ' ')
      .replace(/\/\*[\s\S]*?\*\//g, ' ');
    if (bare.includes(';')) throw new Error('A job is one statement.');
    const S = schemaName;
    const shapes = [
      new RegExp(`^CREATE\\s+(UNIQUE\\s+)?INDEX\\s+(CONCURRENTLY\\s+)?(IF\\s+NOT\\s+EXISTS\\s+)?\\w+\\s+ON\\s+(ONLY\\s+)?${S}\\.\\w+`, 'i'),
      new RegExp(`^CREATE\\s+MATERIALIZED\\s+VIEW\\s+(IF\\s+NOT\\s+EXISTS\\s+)?${S}\\.\\w+`, 'i'),
      new RegExp(`^REINDEX\\s+(\\([^)]*\\)\\s+)?(INDEX|TABLE)\\s+(CONCURRENTLY\\s+)?${S}\\.\\w+$`, 'i'),
    ];
    if (!shapes.some(re => re.test(bare))) {
      throw new Error(`Job SQL must be CREATE [UNIQUE] INDEX … ON ${S}.<table>, CREATE MATERIALIZED VIEW ${S}.<name> or REINDEX INDEX|TABLE ${S}.<name>.`);
    }
    // Every table read is this schema's, and no other schema is named at all.
    for (const m of bare.matchAll(/\b(?:FROM|JOIN)\s+([^\s(,)]+)/gi)) {
      if (!m[1].toLowerCase().startsWith(`${S}.`)) throw new Error(`Job SQL may read only ${S}.* tables (found ${m[1]}).`);
    }
    const others = [...schemas.filter(s => s !== S), 'public', 'pg_catalog', 'information_schema'];
    const foreign = others.find(o => new RegExp(`\\b${o}\\s*\\.`, 'i').test(bare));
    if (foreign) throw new Error(`Job SQL may touch only the ${S} schema (found ${foreign}).`);
  }

  async _executeJobAsync(jobId) {
    // Mark as running
    await this.pool.query(
      `UPDATE public.optimization_jobs SET status = 'running', started_at = NOW() WHERE id = $1`,
      [jobId]
    );

    const job = await this.getJob(jobId);
    if (!job || require('./biData').off()) return;

    console.log(`⚙️  Running optimization job #${jobId}: ${job.description || job.job_type}`);

    // Use a separate long-lived connection without a statement timeout
    const client = await this.pool.connect();
    try {
      // CREATE INDEX CONCURRENTLY cannot run inside a transaction
      await client.query('COMMIT').catch(() => {});
      await client.query(job.sql);

      await this.pool.query(
        `UPDATE public.optimization_jobs
         SET status = 'completed', completed_at = NOW()
         WHERE id = $1`,
        [jobId]
      );
      console.log(`✅ Optimization job #${jobId} completed`);
    } catch (err) {
      console.error(`❌ Optimization job #${jobId} failed:`, err.message);
      await this.pool.query(
        `UPDATE public.optimization_jobs
         SET status = 'failed', completed_at = NOW(), error_message = $1
         WHERE id = $2`,
        [err.message, jobId]
      );
    } finally {
      client.release();
    }
  }
}

module.exports = new OptimizationJobService();

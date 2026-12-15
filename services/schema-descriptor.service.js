const claudeService = require('./llm.claude');
const dbService = require('./db.pg');

/**
 * Schema Descriptor Service
 *
 * Automatically generates human-readable descriptions of database schemas
 * for use in SQL generation prompts
 */
class SchemaDescriptorService {
  // Uses the shared db.pg pool — no dedicated pool needed.
  get pool() { return dbService.pool; }

  /**
   * Generate a comprehensive description of a schema
   * @param {string} schemaName - The schema name (e.g., 'zer4u')
   * @param {Object} [pool] - Optional pg Pool to use (pass zer4u pool for zer4u schema)
   * @returns {Promise<string>} - Human-readable schema description
   */
  async generateSchemaDescription(schemaName, pool = null) {
    console.log(`📊 Generating description for schema: ${schemaName}`);

    const client = await (pool || this.pool).connect();

    try {
      // Step 1: Get all tables in the schema
      const tablesResult = await client.query(`
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = $1
        ORDER BY table_name
      `, [schemaName]);

      const tables = tablesResult.rows.map(r => r.table_name);

      // Step 1b: Get materialized views. Postgres does NOT list these in
      // information_schema, so they must be read from pg_matviews — otherwise the
      // generated description omits the MVs entirely and the SQL generator never
      // learns their (differently-named) columns, e.g. mv_sales_by_store.store_number.
      const mvResult = await client.query(`
        SELECT matviewname
        FROM pg_matviews
        WHERE schemaname = $1
        ORDER BY matviewname
      `, [schemaName]);
      const matviews = mvResult.rows.map(r => r.matviewname);
      console.log(`  Found ${tables.length} tables, ${matviews.length} materialized views`);

      // Step 2: Get detailed info for each table + materialized view
      const tableSchemas = [];

      for (const tableName of tables) {
        tableSchemas.push(await this._getTableInfo(client, schemaName, tableName));
      }
      for (const mvName of matviews) {
        tableSchemas.push(await this._getMatviewInfo(client, schemaName, mvName));
      }

      // Step 3: Use Claude to generate a comprehensive description
      const rawSchemaText = this._formatSchemaForClaude(schemaName, tableSchemas);

      const systemPrompt = `You are a database schema documentation expert. Your task is to analyze a PostgreSQL schema structure and create a clear, comprehensive description that will be used by an AI agent to generate SQL queries.

Focus on:
1. Table purposes and business context
2. Key columns and their meanings
3. Relationships between tables (based on column name patterns)
4. Data types and constraints
5. Potential join paths
6. Materialized views (entries marked "Materialized View"): these are pre-aggregated and MUCH faster. For each, state exactly which business questions it answers and list its EXACT column names. IMPORTANT: a materialized view may name a column differently from the base tables (e.g. a store key exposed as "store_number" even though base tables use "store_id"). Always document and instruct use of the view's OWN column names — never assume base-table column names apply to a view.

Output a well-structured description that an AI can use to understand the schema and write accurate SQL queries.`;

      const userMessage = `Please analyze this database schema and create a comprehensive description:

Schema: ${schemaName}

${rawSchemaText}

Create a description that explains:
- What each table contains (infer from table and column names)
- Key columns in each table
- Likely relationships between tables
- How to query common business questions

Format the description in a clear, structured way.`;

      console.log(`  Generating description with Claude...`);

      // Claude only PRETTIFIES the already-complete raw schema map (rawSchemaText
      // holds every table/MV's exact columns + samples). If that call fails — e.g.
      // a deprecated/unavailable model id — fall back to the raw map so the SQL
      // generator ALWAYS gets the real, current columns and never has to guess.
      // Pinned to a current model on purpose: env CLAUDE_MODEL has historically held
      // a now-404 id (claude-sonnet-4-20250514), which silently broke regeneration.
      const DESCRIPTOR_MODEL = process.env.SCHEMA_DESCRIPTOR_MODEL || 'claude-sonnet-4-6';
      let description;
      try {
        const rawResult = await claudeService.sendOneShot(
          systemPrompt,
          userMessage,
          { model: DESCRIPTOR_MODEL, maxTokens: 8192 }
        );
        description = (rawResult && typeof rawResult === 'object' && 'text' in rawResult) ? rawResult.text : rawResult;
        if (!description || !String(description).trim()) throw new Error('empty description from model');
        console.log(`  ✅ Generated ${description.length} characters (model ${DESCRIPTOR_MODEL})`);
      } catch (err) {
        console.warn(`  ⚠️  Claude prettify failed (${err.message}) — falling back to raw deterministic schema map`);
        description = rawSchemaText;
      }

      // Appended AFTER the model's prose, deterministically, so it can never
      // be paraphrased away or dropped: which join keys actually duplicate.
      // This is the generic form of a bug found on hypertoy — products.part
      // held 62,163 rows for 55,189 distinct parts, so every query joining it
      // before aggregating inflated revenue by 44.6% (₪190.7M vs a true
      // ₪131.8M) with no error and entirely plausible-looking numbers. Any
      // schema can have this; measuring it beats hand-writing a rule per
      // dataset.
      return description
        + this._buildExactColumnsSection(schemaName, tableSchemas, description)
        + await this._buildJoinKeyReport(client, schemaName, tableSchemas);

    } catch (error) {
      console.error('❌ Error generating schema description:', error.message);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * The model's prose lists only "key columns" and has been seen to invent
   * some: bigud's description gave `products.category`, which does not exist
   * (the column is item_type), and every one of the 10 "column category does
   * not exist" first-attempt failures in Dec 2026 traced back to it. Each such
   * failure costs a second SQL generation (~7s). So, appended deterministically
   * after the prose: every table/MV's real columns straight from the catalog,
   * plus an explicit correction for each column the prose names on a table
   * that does not have it. Task #126.
   * @private
   */
  _buildExactColumnsSection(schemaName, tableSchemas, description) {
    const ident = name => (/^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name}"`);
    const lines = tableSchemas.map(t =>
      `- \`${schemaName}.${t.tableName}\`${t.isMatview ? ' (MV)' : ''}: ${t.columns.map(c => ident(c.name)).join(', ')}`);

    // A heading names a table; the backticked first cells of the markdown
    // table rows under it are the columns the prose claims that table has.
    const byName = new Map(tableSchemas.map(t => [t.tableName, new Set(t.columns.map(c => c.name))]));
    const invented = [];
    let current = null;
    for (const line of String(description).split('\n')) {
      const heading = line.match(/^#{2,4}\s.*?`(?:[a-z0-9_]+\.)?([a-z0-9_]+)`/i);
      if (heading) { current = byName.has(heading[1]) ? heading[1] : null; continue; }
      const row = current && line.match(/^\|\s*`([^`]+)`/);
      if (!row) continue;
      for (const name of row[1].split('/').map(s => s.replace(/`/g, '').trim())) {
        // A first cell naming a table is a table-of-tables listing, not a column.
        if (name && !byName.has(name) && !byName.get(current).has(name)) invented.push(`- \`${schemaName}.${current}\` has NO column \`${name}\`.`);
      }
    }

    return `\n\n## Exact columns (read from the database — authoritative)

This list is complete. A column not listed for a table or view does NOT exist on it, even if the description above suggests it does. Before using a column, check it here for the exact table you are selecting from — columns of the same name are not shared between tables.

${lines.join('\n')}
${invented.length ? `\n**Corrections to the description above:**\n${[...new Set(invented)].join('\n')}\n` : ''}`;
  }

  /**
   * Measures, for every plausible join-key column in every table, whether that
   * column is actually UNIQUE — and reports the ones that aren't, because those
   * are the columns that silently multiply measures when joined before an
   * aggregate. Purely mechanical: no per-dataset knowledge, so a newly added
   * schema gets the same protection without anyone hand-writing a rule.
   *
   * Scoped to id/code/key-shaped column names on tables small enough to be
   * lookups, so this stays a handful of cheap COUNT DISTINCT queries rather
   * than a full profiling pass over a 40M-row fact table.
   * @private
   */
  async _buildJoinKeyReport(client, schemaName, tableSchemas) {
    const KEYISH = /(^|_)(id|code|key|part|sku|barcode|number)$/i;
    const MAX_LOOKUP_ROWS = 2_000_000;
    const findings = [];

    for (const table of tableSchemas) {
      if (table.isMatview || table.rowCount === 0 || table.rowCount > MAX_LOOKUP_ROWS) continue;
      const candidates = table.columns.filter(c => KEYISH.test(c.name)).slice(0, 6);
      for (const col of candidates) {
        try {
          const { rows } = await client.query(
            `SELECT COUNT(*) AS total, COUNT(DISTINCT "${col.name}") AS distinct_vals FROM ${schemaName}."${table.tableName}"`
          );
          const total = parseInt(rows[0].total, 10);
          const distinct = parseInt(rows[0].distinct_vals, 10);
          // Only near-unique columns matter. A column with few distinct values
          // (products.family_code: 384 of 62,163) is an ATTRIBUTE — nobody
          // joins a fact table to it, and reporting it as a hazard just adds
          // noise that discourages legitimate GROUP BYs. The dangerous shape
          // is a column that looks like a primary key and almost is, but has
          // a few thousand duplicates hiding in it.
          const uniqueness = distinct / total;
          if (total > 0 && distinct < total && uniqueness >= 0.5) {
            findings.push({ table: table.tableName, column: col.name, total, distinct, dupes: total - distinct });
          }
        } catch {
          // A column that can't be counted (exotic type) simply isn't reported.
        }
      }
    }

    if (findings.length === 0) {
      return `\n\n## Join-key uniqueness (measured from real data)\n\nEvery id/code/key column checked in this schema is unique within its table, so a straight JOIN on any of them cannot duplicate fact rows.\n`;
    }

    // No inflation factor is quoted: the real multiplier depends on which keys
    // actually appear in the fact table, not on the lookup's own row ratio.
    // On hypertoy, products.part is only 1.13x duplicated overall, yet the
    // duplicated parts are high-volume sellers, so revenue inflated 1.45x.
    // Quoting the table-level ratio would understate the damage.
    const lines = findings
      .sort((a, b) => b.dupes - a.dupes)
      .map(f => `- \`${schemaName}.${f.table}.${f.column}\` — ${f.total.toLocaleString('en-US')} rows but only ${f.distinct.toLocaleString('en-US')} distinct values (${f.dupes.toLocaleString('en-US')} duplicate rows).`);

    return `\n\n## Join-key uniqueness (measured from real data — NOT inferred)

**These columns look like unique keys but are NOT.** Joining a fact table to them before aggregating silently inflates every SUM/COUNT, with no error and entirely plausible-looking numbers. The inflation can be far larger than the duplicate count suggests, because duplicated keys are often the high-volume ones (measured case: a lookup only 1.13x duplicated inflated revenue by 1.45x):

${lines.join('\n')}

When you need attributes from one of these tables, deduplicate first:
\`\`\`sql
WITH lookup AS (
  SELECT DISTINCT ON (join_key) join_key, attribute
  FROM ${schemaName}.the_table
  ORDER BY join_key
)
SELECT l.attribute, SUM(f.measure) FROM ${schemaName}.fact_table f JOIN lookup l USING (join_key) GROUP BY 1
\`\`\`
`;
  }

  /**
   * Get detailed information about a table
   * @private
   */
  async _getTableInfo(client, schemaName, tableName) {
    // Get columns
    const columnsResult = await client.query(`
      SELECT
        column_name,
        data_type,
        character_maximum_length,
        is_nullable,
        column_default
      FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2
      ORDER BY ordinal_position
    `, [schemaName, tableName]);

    // Get sample values (first 3 rows)
    const sampleResult = await client.query(`
      SELECT * FROM ${schemaName}.${tableName} LIMIT 3
    `).catch(() => ({ rows: [] })); // Ignore errors if table is empty

    // Get row count
    const countResult = await client.query(`
      SELECT COUNT(*) as count FROM ${schemaName}.${tableName}
    `).catch(() => ({ rows: [{ count: 0 }] }));

    return {
      tableName,
      rowCount: parseInt(countResult.rows[0].count),
      columns: columnsResult.rows.map(col => ({
        name: col.column_name,
        type: col.data_type,
        maxLength: col.character_maximum_length,
        nullable: col.is_nullable === 'YES',
        default: col.column_default
      })),
      sampleRows: sampleResult.rows
    };
  }

  /**
   * Get detailed info about a materialized view. MVs are absent from
   * information_schema, so columns come from pg_attribute/pg_class.
   * @private
   */
  async _getMatviewInfo(client, schemaName, matviewName) {
    const columnsResult = await client.query(`
      SELECT a.attname AS column_name,
             format_type(a.atttypid, a.atttypmod) AS data_type,
             NOT a.attnotnull AS is_nullable
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind = 'm'
        AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum
    `, [schemaName, matviewName]);

    const sampleResult = await client.query(
      `SELECT * FROM ${schemaName}.${matviewName} LIMIT 3`
    ).catch(() => ({ rows: [] }));

    const countResult = await client.query(
      `SELECT COUNT(*) as count FROM ${schemaName}.${matviewName}`
    ).catch(() => ({ rows: [{ count: 0 }] }));

    return {
      tableName: matviewName,
      isMatview: true,
      rowCount: parseInt(countResult.rows[0].count),
      columns: columnsResult.rows.map(col => ({
        name: col.column_name,
        type: col.data_type,
        maxLength: null,
        nullable: col.is_nullable,
        default: null,
      })),
      sampleRows: sampleResult.rows,
    };
  }

  /**
   * Format schema info for Claude
   * @private
   */
  _formatSchemaForClaude(schemaName, tableSchemas) {
    let output = `## Schema: ${schemaName}\n\n`;

    for (const table of tableSchemas) {
      output += table.isMatview
        ? `### Materialized View: ${table.tableName}  (pre-aggregated — PREFER for the aggregate queries it covers; use its EXACT column names)\n`
        : `### Table: ${table.tableName}\n`;
      output += `Rows: ${table.rowCount.toLocaleString()}\n\n`;

      output += `**Columns:**\n`;
      for (const col of table.columns) {
        const typeStr = col.maxLength
          ? `${col.type}(${col.maxLength})`
          : col.type;
        const nullStr = col.nullable ? 'NULL' : 'NOT NULL';
        output += `- ${col.name}: ${typeStr} ${nullStr}\n`;
      }

      if (table.sampleRows.length > 0) {
        output += `\n**Sample Data:**\n`;
        output += '```\n';
        output += JSON.stringify(table.sampleRows, null, 2);
        output += '\n```\n';
      }

      output += '\n---\n\n';
    }

    return output;
  }

  /**
   * Get a cached description from the DB, or generate a new one.
   * @param {string} schemaName - Schema name
   * @param {boolean} forceRegenerate - Force regeneration even if cached
   * @param {Object} [schemaPool] - Pool pointing to the DB that contains schemaName (for generation)
   * @param {Object} [cachePool]  - Pool for reading/writing the cache table (defaults to main DB pool)
   * @returns {Promise<string>} - Schema description
   */
  async getDescription(schemaName, forceRegenerate = false, schemaPool = null, cachePool = null) {
    const cp = cachePool || this.pool;

    // Check DB cache
    if (!forceRegenerate) {
      try {
        const result = await cp.query(
          'SELECT description FROM public.schema_descriptions WHERE schema_name = $1',
          [schemaName]
        );
        if (result.rows.length > 0) {
          console.log(`📄 Using cached description for ${schemaName} (DB)`);
          return result.rows[0].description;
        }
      } catch (err) {
        console.warn(`⚠️  DB cache read failed for ${schemaName}: ${err.message}`);
      }
    }

    // Generate new description using the pool that has the actual schema tables
    const description = await this.generateSchemaDescription(schemaName, schemaPool);

    // Save to DB cache
    try {
      await cp.query(
        `INSERT INTO public.schema_descriptions (schema_name, description, generated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (schema_name) DO UPDATE
           SET description = EXCLUDED.description, generated_at = NOW()`,
        [schemaName, description]
      );
      console.log(`💾 Cached description for ${schemaName} in DB`);
    } catch (err) {
      console.warn(`⚠️  Failed to cache description in DB: ${err.message}`);
    }

    return description;
  }

}

module.exports = new SchemaDescriptorService();

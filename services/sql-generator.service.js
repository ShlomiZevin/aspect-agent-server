const llmService = require('./llm');
const schemaDescriptorService = require('./schema-descriptor.service');
const slowQueryService = require('./slow-query.service');
const { getPool: getZer4uPool } = require('./db.zer4u');

/**
 * SQL Generator Service (Helper Agent)
 *
 * Uses Claude to translate natural language questions into SQL queries
 * This is a stateless helper - NOT a crew member
 */
class SQLGeneratorService {
  constructor() {
    // Cache slow queries per schema for 5 minutes to avoid fetching on every call
    this._antiPatternCache = new Map(); // schemaName -> { queries, fetchedAt }
    // schemaName -> { relations, fetchedAt } — real tables/matviews, used to
    // catch schema rules that reference relations which no longer exist.
    this._relationCache = new Map();
  }

  /**
   * Generate SQL query from natural language question
   *
   * @param {string} question - The user's question in natural language
   * @param {string} schemaName - The schema to query (e.g., 'zer4u')
   * @param {Object} options - Additional options
   * @param {string} options.schemaDescription - Pre-loaded schema description (optional)
   * @param {string} options.agentName - Agent name for usage logging
   * @param {string} options.conversationId - Conversation ID for usage logging
   * @param {number|string} options.userId - User ID for usage logging
   * @returns {Promise<Object>} - { sql, explanation, tables }
   */
  async generateSQL(question, schemaName, options = {}) {
    console.log(`🤖 SQL Generator: Translating question for schema "${schemaName}"`);
    console.log(`   Question: "${question}"`);

    try {
      // Step 1: Get schema description (cached in zer4u DB). schemaPool used
      // to be passed as null here, which falls back to schema-descriptor's
      // OWN default pool (the platform DB) — silently generating "0 tables
      // found" for any schema whose cache hadn't already been warmed by the
      // reload pipeline (data-reload.service.js passes the right pool at
      // swap time). Every customer schema lives in the same zer4u_db
      // database regardless of dataset, so the same pool is correct here too.
      const schemaDescription = options.schemaDescription ||
        await schemaDescriptorService.getDescription(schemaName, false, getZer4uPool(), getZer4uPool());

      // Step 2: Fetch slow query anti-patterns (cached)
      const antiPatterns = await this._getAntiPatterns(schemaName);

      // Step 2b: verify the hand-written rules still match reality
      const ruleCorrections = await this._getRuleCorrections(schemaName);

      // Step 3: Build the prompt for Claude
      const systemPrompt = this._buildSystemPrompt(schemaName, schemaDescription, antiPatterns, ruleCorrections)
        + this._buildDataRecencySection(schemaName, options.dataThroughDate);
      let userMessage = this._buildUserMessage(question);

      // Self-correction: if a previous attempt failed when executed, feed the exact
      // PostgreSQL error + the failing SQL back so the model fixes that specific problem.
      if (options.previousError) {
        userMessage += `\n\nIMPORTANT — your previous query FAILED when executed against PostgreSQL. Return a corrected query that fixes this exact error.\n\nPrevious SQL:\n${options.previousSql || ''}\n\nDatabase error:\n${options.previousError}\n\nCommon fixes: qualify ambiguous columns with their table alias; cast TEXT numeric columns as NULLIF(col::text,'')::numeric before SUM/arithmetic; never reference a non-ASCII (Hebrew) column directly — use a materialized view's column instead; wrap every division denominator in NULLIF(x,0); when using GROUP BY, wrap measures in SUM(...). If the requested data genuinely does not exist in the schema, return a query that selects zero rows (e.g. WHERE false) rather than referencing a missing column.`;
      }

      console.log(`   Calling Claude to generate SQL (${antiPatterns.length} anti-patterns loaded)...`);

      // Step 3: Call Claude via central router so usage is logged
      const response = await llmService.sendOneShot(
        systemPrompt,
        userMessage,
        {
          model: 'claude-sonnet-4-6',
          maxTokens: 4096,
          jsonOutput: true,
          // NL->SQL is a single-correct-answer task, but this ran at the
          // provider default (temperature 1.0) since day one — so asking the
          // identical question twice produced materially different SQL, with
          // a different grain and therefore different numbers. Pinned to 0:
          // the same question against the same schema now yields the same
          // query. (Not fully deterministic end to end — the injected
          // anti-pattern list changes as production traffic changes — but it
          // removes the dominant source of drift.)
          temperature: 0,
          // Callers that are not the chat path can label their own usage rows
          // (Insights passes 'insights_sql_generation'), so per-customer key
          // attribution and "which product asked" stay separable.
          context: options.usageContext || 'sql_generation',
          agentName: options.agentName,
          conversationId: options.conversationId,
          userId: options.userId,
        }
      );

      // Step 4: Parse response (safety validation happens in data-query.service before execution)
      const result = this._parseResponse(response);

      console.log(`   ✅ Generated SQL for ${result.tables.length} tables`);

      return result;

    } catch (error) {
      console.error('❌ SQL Generation failed:', error.message);
      throw new Error(`Failed to generate SQL: ${error.message}`);
    }
  }

  /**
   * Cross-checks the hand-written schema rules against what the database
   * ACTUALLY contains, and returns a correction block for the prompt.
   *
   * The rules in _getSchemaSpecificRules() are the highest-authority layer the
   * model sees ("CRITICAL — follow exactly"), but they are static text that
   * silently rots as schemas change. Found live 2026-08-10: the zer4u rules
   * instruct the model to join through `mv_sales_by_store_month`,
   * `mv_sales_by_store` and `mv_sales_by_month` — none of which exist any more
   * (zer4u has only mv_sales_by_product and mv_sales_by_product_month). Every
   * zer4u store/target/revenue question therefore failed outright with
   * "relation does not exist", or fell back to a zero-row query. No amount of
   * downstream verification can fix a query aimed at a table that isn't there.
   *
   * Generic by construction: it reads the real catalog, so it protects any
   * dataset whose rules drift, without anyone re-auditing them by hand.
   * @private
   */
  async _getRuleCorrections(schemaName) {
    const cached = this._relationCache.get(schemaName);
    let relations = cached && (Date.now() - cached.fetchedAt) < 5 * 60 * 1000 ? cached.relations : null;

    if (!relations) {
      try {
        const pool = getZer4uPool(); // the shared customer-data pool — every dataset schema lives in it
        const { rows } = await pool.query(
          `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = $1
           UNION
           SELECT matviewname AS name FROM pg_matviews WHERE schemaname = $1`,
          [schemaName]
        );
        relations = rows.map(r => r.name);
        this._relationCache.set(schemaName, { relations, fetchedAt: Date.now() });
      } catch (err) {
        console.warn(`⚠️  Could not verify relations for ${schemaName}: ${err.message}`);
        return '';
      }
    }
    if (relations.length === 0) return '';

    const rules = this._getSchemaSpecificRules(schemaName);
    const referenced = new Set();
    const re = new RegExp(`\\b${schemaName}\\.([a-z0-9_]+)`, 'gi');
    let m;
    while ((m = re.exec(rules)) !== null) referenced.add(m[1].toLowerCase());

    const existing = new Set(relations.map(r => r.toLowerCase()));
    const missing = [...referenced].filter(r => !existing.has(r));
    if (missing.length === 0) return '';

    console.warn(`⚠️  ${schemaName}: schema rules reference ${missing.length} non-existent relation(s): ${missing.join(', ')}`);
    return `

## ⚠ CORRECTION TO THE RULES ABOVE — VERIFIED AGAINST THE LIVE DATABASE

The schema-specific rules above are partly out of date. These relations are named there but **DO NOT EXIST** and must never appear in your query:
${missing.map(r => `- \`${schemaName}.${r}\` — DOES NOT EXIST`).join('\n')}

The relations that genuinely exist in \`${schemaName}\` right now are:
${relations.sort().map(r => `- \`${schemaName}.${r}\``).join('\n')}

Where a rule above tells you to use a non-existent relation, ignore that instruction and build the query from the real relations listed here (and the schema description at the top, which is generated from the live database). Do NOT invent a substitute name that merely looks similar.`;
  }

  /**
   * Fetch recent slow/error/timeout queries for a schema (5-min cache).
   * Returns empty array on failure so generation is never blocked.
   * @private
   */
  async _getAntiPatterns(schemaName) {
    const cached = this._antiPatternCache.get(schemaName);
    if (cached && (Date.now() - cached.fetchedAt) < 5 * 60 * 1000) {
      return cached.queries;
    }
    try {
      const queries = await slowQueryService.getSlowQueries({ agentName: schemaName, limit: 20 });
      this._antiPatternCache.set(schemaName, { queries, fetchedAt: Date.now() });
      return queries;
    } catch (err) {
      console.warn(`⚠️  Failed to load slow query anti-patterns: ${err.message}`);
      return [];
    }
  }

  /**
   * Build system prompt for SQL generation
   * @private
   */
  _buildSystemPrompt(schemaName, schemaDescription, antiPatterns = [], ruleCorrections = '') {
    return `You are an expert PostgreSQL query generator. Your task is to translate natural language questions into accurate SQL queries.

## Schema Information

${schemaDescription}

## Your Task

Generate a PostgreSQL query that answers the user's question based on the schema above.

## Rules

1. **Schema**: Always use the "${schemaName}" schema (e.g., ${schemaName}.table_name)
2. **Accuracy**: Only use tables and columns that exist in the schema
3. **Clarity**: Prefer readable queries with proper aliases and formatting
4. **Performance**: Use appropriate JOINs, WHERE clauses, and LIMIT when needed
5. **Safety**: Never generate DROP, DELETE, UPDATE, INSERT, or other destructive operations
6. **Column Names**: EXISTING source column names with spaces or Hebrew characters MUST be quoted with double quotes. But for an ALIAS you invent yourself (\`AS ...\`), always use snake_case with NO spaces — e.g. \`AS transaction_count_drop\`, never \`AS "transaction count drop"\`. This matters beyond style: a quoted alias that echoes the user's own wording (e.g. "transaction drop", "sales drop") can accidentally contain a forbidden DDL/DML word (DROP, CREATE, ALTER, ...) as a stand-alone word, which trips the query-safety guard and rejects an otherwise-valid SELECT. snake_case never has this problem, since the guard only matches whole words.
7. **Aggregations**: Use appropriate GROUP BY, ORDER BY, and aggregate functions
8. **JOIN FAN-OUT — CHECK THIS EVERY TIME YOU JOIN BEFORE AGGREGATING**: joining a fact table to a lookup/dimension table whose join key is NOT unique silently MULTIPLIES every measure. One fact row matching 2 lookup rows is counted twice, and the result looks completely normal — no error, no warning, just inflated totals. This is the single most damaging mistake you can make here: a real case on this platform inflated total revenue by 44.6% (₪190.7M reported against a true ₪131.8M) because the product lookup held ~7,000 duplicate keys, and it went unnoticed because every individual number still looked plausible.
   - Treat a lookup table's key as NOT unique unless the schema information above explicitly says it is.
   - When you only need descriptive attributes (a name, a family, a category) from a lookup table, deduplicate it first instead of joining it raw:
     \`\`\`sql
     WITH lookup AS (
       SELECT DISTINCT ON (join_key) join_key, attribute_you_need
       FROM schema.lookup_table
       ORDER BY join_key
     )
     SELECT l.attribute_you_need, SUM(f.measure)
     FROM schema.fact_table f
     JOIN lookup l ON f.join_key = l.join_key
     GROUP BY 1
     \`\`\`
   - A sanity check you can apply mentally: the sum of your measure across all groups must equal the sum of that measure on the fact table alone. If a join could make it larger, the join is wrong.
   - This applies to EVERY schema and every lookup table (products, items, parts, stores, branches, customers, suppliers), not just the ones named in the schema-specific rules below.
   - **Comparing two periods (this month vs last month, Nov vs Oct)**: NEVER join a table to itself on the entity key with one alias filtered to each period — every daily row of one period then repeats for every daily row of the other, multiplying both totals ~30x (a real case reported a store at ₪39.5M for a month whose true total was ₪1.27M). Aggregate each period on its own first (one CTE per period, GROUP BY the key, then join the CTEs), or use one pass: \`SUM(x) FILTER (WHERE date BETWEEN ...) AS nov, SUM(x) FILTER (WHERE date BETWEEN ...) AS oct ... GROUP BY key\`.
9. **Limits**: Add a LIMIT ONLY when the user explicitly asked for a specific count ("top 10", "the 5 highest", "first 20"). For "all", "every", "the full list", "don't limit", or any plain unqualified listing question — DO NOT add a LIMIT yourself, no matter how large the table is (not even a "safety" LIMIT 500/1000/5000). This applies even to the biggest tables listed below. The application enforces its own upstream safety cap after your query runs, so row count is never your problem to solve — a query with no LIMIT clause at all is the CORRECT answer for these questions, not a risk to protect against.
10. **PARTIAL vs COMPLETE period comparisons — check this on EVERY "latest/most recent day/week/month" question**: before comparing the most recent bucket (day/week/month) against prior buckets — a trend, a "declining" ranking, "who's behind" — check whether that most recent bucket actually has a FULL period's worth of data. If the data's last date (see DATA RECENCY below) falls mid-week or mid-month, the final bucket is PARTIAL: e.g. a week bucket ending on the last loaded date may hold only 4 of 7 days. Comparing a partial bucket's raw total against complete buckets' totals/averages mechanically produces a large "decline" for almost every entity, in direct proportion to the missing day-count — that is a methodology artifact, not a real finding (a bucket missing 3 of 7 days will show roughly a 40-45% "drop" no matter how the business is actually doing). Fix it one of two ways: (a) exclude the partial trailing bucket and compare using the LAST COMPLETE bucket instead, or (b) explicitly prorate — divide by \`COUNT(DISTINCT date)\` within each bucket before comparing, not by the raw period total. Never present a partial-bucket-vs-complete-bucket comparison as a "decline" without one of these adjustments; if you do use a partial period, say so explicitly in your reasoning so the caller isn't misled. Applies to any grain (day, week, month, quarter) and any dataset — not just the one used in the worked example under RULE 3.8 below.
11. **No total rows**: never append a TOTAL / subtotal / "סה\"כ" row to a per-group result (no \`UNION ALL SELECT 'TOTAL', SUM(...)\`), and never mix rows of different grains in one result. Every row must be one group. Whoever reads the result adds the rows up, and a total row gets added in with them — a real answer reported 10,930 club sign-ups for 5,465 because the 55-row result held its own TOTAL row. If the user wants the overall total, it is the sum of the rows; if they want ONLY the total, return one row without the groups.
${this._getSchemaSpecificRules(schemaName)}${ruleCorrections}
${this._buildManifestSection(schemaName)}${this._buildAntiPatternsSection(antiPatterns)}
## Output Format

Respond with ONLY a JSON object (no markdown, no explanation):

{
  "sql": "SELECT ... FROM ${schemaName}.table ...",
  "explanation": "Brief explanation of what this query does",
  "tables": ["table1", "table2"],
  "confidence": "high" | "medium" | "low"
}

RANKINGS — ALWAYS "ORDER BY <measure> DESC NULLS LAST".
Postgres sorts NULLs FIRST on a DESC order, so a "top 10 by value" query over a
measure that is NULL for even a handful of rows returns those empty rows at the
top. The ranking looks right, is sorted correctly, and is wrong. Add NULLS LAST
to every descending ranking, and prefer filtering the measure IS NOT NULL when
the question implies the measure must exist.

ANSWERABILITY — DO NOT SUBSTITUTE A DIFFERENT ENTITY.
If the question asks about something this schema does not contain, the correct
answer is to say so. It is NOT to find the nearest available thing and measure
that instead. Asked for sales staff when the schema has no staff, returning
daily revenue rows is a wrong answer, not a partial one: the numbers are real,
the subject is not, and nothing downstream can tell the difference.

So when the requested entity or measure does not exist:
1. Set "confidence" to "low".
2. Name the missing thing explicitly in "explanation" — "this schema has no
   seller/staff dimension", not "limited data available".
3. Emit a query that RETURNS THAT FACT rather than substitute data, e.g.
   SELECT NULL AS <requested_thing>, 'not available in this dataset' AS note
   A single explanatory row is a truthful answer. A ranking of the wrong
   entity is not.

This applies to a missing dimension (staff, customers, channel), a missing
measure (discount, commission, invoice count) and a missing grain alike.`;
  }

  /**
   * Schema-specific SQL rules injected into the prompt.
   * Keeps zer4u, newdeli, thestock and hypertoy rules separate — no cross-contamination.
   * @private
   */
  _getSchemaSpecificRules(schemaName) {
    if (schemaName === 'hypertoy') {
      return require('./schema-rules/hypertoy.rules').hypertoyRules(schemaName);
    }

    if (schemaName === 'thestock') {
      return require('./schema-rules/thestock.rules').thestockRules(schemaName);
    }

    if (schemaName === 'newdeli') {
      return require('./schema-rules/newdeli.rules').newdeliRules(schemaName);
    }

    // Rules extracted to their own module and rewritten against the live
    // schema — the inline version named 9 materialized views that do not
    // exist. See services/schema-rules/zer4u.rules.js.
    if (schemaName === 'zer4u') {
      return require('./schema-rules/zer4u.rules').zer4uRules(schemaName);
    }

    // Rewritten 2026-08-19 for the four-file delivery — see
    // services/schema-rules/zolstock.rules.js. The former inline block
    // described columns and views that the new data model removed entirely.
    if (schemaName === 'zolstock') {
      return require('./schema-rules/zolstock.rules').zolstockRules(schemaName);
    }

    // An online-grocery ORDER model, not a point of sale: two row kinds in the
    // line table, the date on the order, and subsidy sitting beside revenue
    // rather than inside it. See services/schema-rules/superhist.rules.js.
    if (schemaName === 'superhist') {
      return require('./schema-rules/superhist.rules').superhistRules(schemaName);
    }

    // A Qlik wide fact with eight row kinds, two dimensions that multiply a
    // join, and a main-warehouse stock repeated per store. See
    // services/schema-rules/bigud.rules.js.
    if (schemaName === 'bigud') {
      return require('./schema-rules/bigud.rules').bigudRules(schemaName);
    }

    // One sales table (receipt lines), no categories, returns as negative
    // lines. See services/schema-rules/idan2000.rules.js.
    if (schemaName === 'idan2000') {
      return require('./schema-rules/idan2000.rules').idan2000Rules(schemaName);
    }

    // The TechZone demo (task #112): anchor every period on the last closed
    // month of the finance books, finance only through its views. See
    // services/schema-rules/aspect.rules.js.
    if (schemaName === 'aspect') {
      return require('./schema-rules/aspect.rules').aspectRules(schemaName);
    }

    // The real-estate developer demo: route every question to the views that
    // hold the agreed definitions. See services/schema-rules/realestate.rules.js.
    if (schemaName === 'realestate') {
      return require('./schema-rules/realestate.rules').realestateRules(schemaName);
    }

    if (schemaName === 'tevanaot') {
      return require('./schema-rules/tevanaot.rules').tevanaotRules(schemaName);
    }

    return '';
  }

  /**
   * Anchors every relative time window to the date the DATA actually ends,
   * not to today.
   *
   * A dataset is a periodic export, not a live feed, so "the last 4 weeks"
   * relative to CURRENT_DATE is empty whenever the load is behind. Measured
   * 2026-08-11: thestock ends 2026-04-27 (106 days stale) and newdeli ends
   * 2026-05-03 (100 days). Every recent-window question against them —
   * "this quarter's target", "last 4 weeks vs the prior 4", "the past 12
   * weeks" — correctly returned ZERO rows, and the model had no way to know
   * why. That was 4 of the 5 remaining zero-row failures in the suite, from
   * one shared cause.
   *
   * The investigation pipeline already resolves this date for its own PLAN and
   * write-up steps; it simply was never handed to the step that writes the
   * WHERE clause.
   * @private
   */
  _buildDataRecencySection(schemaName, dataThroughDate) {
    if (!dataThroughDate) return '';
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
    const year = today.slice(0, 4);
    const y = new Date(`${today}T12:00:00Z`); y.setUTCDate(y.getUTCDate() - 1);
    const yesterday = y.toISOString().slice(0, 10);
    // "Last month" is the calendar month before the data's last month ("today").
    const thru = new Date(`${String(dataThroughDate).slice(0, 10)}T12:00:00Z`);
    const prevMonthStart = new Date(Date.UTC(thru.getUTCFullYear(), thru.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
    const prevMonthEnd = new Date(Date.UTC(thru.getUTCFullYear(), thru.getUTCMonth(), 0)).toISOString().slice(0, 10);
    // Decided here, not by the model: on a day the export was late it still
    // queried yesterday and returned nothing (2026-12-29).
    const thruDay = String(dataThroughDate).slice(0, 10);
    const yesterdayRule = yesterday > thruDay
      ? `**"Yesterday" / "אתמול" (${yesterday}) and "today" / "היום" (${today}) are NOT in the data yet — it ends on ${thruDay}.** For "yesterday" or "today" query \`d = DATE '${thruDay}'\` (the latest day there is), never ${yesterday}, and start the explanation with "The data ends on ${thruDay} — showing that day."`
      : `**"Yesterday" / "אתמול" and "today" / "היום" are calendar days, not offsets from the data's end: today is ${today}, yesterday is ${yesterday}.** A nightly export usually ends on yesterday, so "yesterday's sales" is \`d = DATE '${yesterday}'\` — never ${thruDay} minus one day.`;
    return `

## ⏱ DATA RECENCY — ANCHOR EVERY RELATIVE DATE TO THIS

**The data in \`${schemaName}\` ends on ${dataThroughDate}. Treat that date as "today".**

This is a periodic export, not a live feed. \`CURRENT_DATE\` is NOT the end of the data, and using it for a relative window silently returns zero rows whenever the export is behind.

- WRONG: \`WHERE d >= CURRENT_DATE - INTERVAL '4 weeks'\`
- RIGHT: \`WHERE d >= DATE '${dataThroughDate}' - INTERVAL '4 weeks' AND d <= DATE '${dataThroughDate}'\`

Apply this to every relative expression — "recent", "last N weeks/months", "this quarter", "year to date", "the trailing 12 months", and to both sides of any period-over-period comparison.

**"The last N months / weeks / days" ("ב-N החודשים האחרונים", "past 3 months") is ALWAYS a rolling window ending on ${dataThroughDate}:** \`d >= DATE '${dataThroughDate}' - INTERVAL 'N months' AND d <= DATE '${dataThroughDate}'\` — never calendar months, never "complete months only", never starting on the 1st. The same words must give the same dates in every language. Name the exact first and last date in the explanation.
**"Last month" / "previous month" / "בחודש שעבר" / "החודש הקודם" — with NO number — is the previous CALENDAR month, ${prevMonthStart} to ${prevMonthEnd}:** \`d >= DATE '${prevMonthStart}' AND d <= DATE '${prevMonthEnd}'\` (or that one month's row in a monthly view). It is NOT a rolling 1-month or 30-day window — only "the last 30 days" / "the past month" / "בחודש האחרון" / "ב-30 הימים האחרונים" is rolling.
When the relation you query has one row per MONTH and no day column (a monthly summary view), "the last N months" is exactly the N months ending with the month of ${dataThroughDate}, that month being partial — N month rows, never N+1 (do not DATE_TRUNC the start back to the 1st of an extra month). "This quarter" means the quarter containing ${dataThroughDate}, not the quarter containing today's date.

${yesterdayRule}

**A month or quarter named WITHOUT a year ("in November", "בנובמבר", "Q3") means that month or quarter of the current year, ${year} — never another year, even when the data also holds it.** If that period of ${year} has no data (it starts after ${dataThroughDate}), still query it for ${year} and say in the explanation: "There is no data for <month> ${year} — please name the year." Do not answer about an earlier year instead.`;
  }

  /**
   * Dataset capability manifest section (Stage 2). Datasets without a
   * manifest get an empty string — behavior unchanged. See
   * services/dataset-manifest/index.js.
   * @private
   */
  _buildManifestSection(schemaName) {
    try {
      const manifest = require('./dataset-manifest').get(schemaName);
      if (!manifest) return '';
      return `\n${require('./dataset-manifest').renderForPrompt(manifest)}\n`;
    } catch (err) {
      console.warn(`⚠️  Manifest render failed for ${schemaName}: ${err.message}`);
      return '';
    }
  }

  /**
   * Build the anti-patterns section from slow query records.
   * Returns empty string if no relevant queries.
   * @private
   */
  _buildAntiPatternsSection(antiPatterns) {
    if (!antiPatterns || antiPatterns.length === 0) return '';

    // A long run that finished is the long run working, not a problem query:
    // listed here it made the model cut the user's period on its own
    // (2026-12-28: "by hour, last 3 months" answered for 1 month).
    const examples = antiPatterns
      .filter(q => q.sql && q.sql.trim().length > 10 && q.query_type !== 'long')
      .slice(0, 8)
      .map(q => {
        const label = q.query_type === 'timeout'
          ? `TIMEOUT (${q.duration_ms}ms)`
          : q.query_type === 'error'
            ? `ERROR: ${(q.error_message || 'unknown').slice(0, 80)}`
            : `SLOW (${q.duration_ms}ms)`;
        const question = q.question ? `Question: "${q.question.slice(0, 100)}"` : '';
        return `-- ${label}${question ? '\n-- ' + question : ''}\n${q.sql.slice(0, 400)}`;
      });

    if (examples.length === 0) return '';

    return `

## AVOID — Known Problem Queries

The following queries caused timeouts or errors in production. Study them and do NOT reproduce their patterns.
Avoid their SHAPE (wrong table, missing view, needless joins or columns) — never the user's request: keep exactly the period, stores and filters the question asks for, even when a listed query covered the same ones. A heavy query gets a longer time budget automatically.

\`\`\`sql
${examples.join('\n\n')}
\`\`\``;
    // The examples are this schema's own. The "key anti-patterns" list that
    // followed them was Zer4U's, sent to every schema with a slow query, and
    // pointed at views no client has (mv_inventory_by_item,
    // mv_sales_by_month) — a schema's own pitfalls belong in its rules file.
  }

  /**
   * Build user message
   * @private
   */
  _buildUserMessage(question) {
    return `Please generate a SQL query for this question:

"${question}"

Remember to respond with ONLY the JSON object.`;
  }

  /**
   * Parse Claude's response
   * @private
   */
  _parseResponse(response) {
    try {
      let cleanResponse = response.trim();
      if (cleanResponse.startsWith('```')) {
        cleanResponse = cleanResponse.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '').trim();
      }

      // Extract the first complete JSON object even if Claude appended extra text
      let parsed;
      try {
        parsed = JSON.parse(cleanResponse);
      } catch {
        const jsonStr = this._extractFirstJSON(cleanResponse);
        if (!jsonStr) throw new Error('No JSON object found in response');
        parsed = JSON.parse(jsonStr);
      }

      // Validate required fields
      if (!parsed.sql) {
        throw new Error('Response missing "sql" field');
      }

      return {
        sql: parsed.sql,
        explanation: parsed.explanation || 'No explanation provided',
        tables: parsed.tables || [],
        confidence: parsed.confidence || 'medium'
      };

    } catch (error) {
      throw new Error(`Failed to parse SQL generation response: ${error.message}`);
    }
  }

  /** @private — returns the first complete JSON object in text, or null */
  _extractFirstJSON(text) {
    let depth = 0, start = -1;
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '{') {
        if (depth === 0) start = i;
        depth++;
      } else if (text[i] === '}') {
        depth--;
        if (depth === 0 && start !== -1) return text.slice(start, i + 1);
      }
    }
    return null;
  }

}

module.exports = new SQLGeneratorService();

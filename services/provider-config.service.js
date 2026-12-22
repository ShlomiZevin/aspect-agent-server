const db = require('./db.pg');
const { providerConfig } = require('../db/schema');
const { eq } = require('drizzle-orm');

/**
 * Provider Configuration Service
 *
 * Stores API keys and provider settings in the DB.
 * DB values override environment variables.
 * Changes take effect immediately for all subsequent LLM calls (no restart needed).
 *
 * Supported keys:
 *   openai_api_key, openai_org_id, openai_project_id
 *   anthropic_api_key, anthropic_admin_api_key
 *   gemini_api_key
 *   gcp_billing_project_id, gcp_billing_dataset, gcp_billing_service_account_json
 */

// Keys that map to environment variable fallbacks
const ENV_FALLBACKS = {
  openai_api_key:                    'OPENAI_API_KEY',
  openai_admin_api_key:              'OPENAI_ADMIN_API_KEY',
  openai_org_id:                     'OPENAI_ORG_ID',
  openai_project_id:                 'OPENAI_PROJECT_ID',
  anthropic_api_key:                 'ANTHROPIC_API_KEY',
  anthropic_admin_api_key:           'ANTHROPIC_ADMIN_API_KEY',
  gemini_api_key:                    'GEMINI_API_KEY',
  gcp_billing_account_id:            'GCP_BILLING_ACCOUNT_ID',
  gcp_billing_project_id:            'GCP_BILLING_PROJECT_ID',
  gcp_billing_dataset:               'GCP_BILLING_DATASET',
  gcp_billing_service_account_json:  'GCP_SERVICE_ACCOUNT_JSON',
  // Data Loader — how many trailing months of fact data to import (0 = all).
  // Not shown on the API Keys page; edited from the Data Loader page.
  // Each agent whose reloader forwards options.importMonths needs its own key here
  // so the per-schema settings endpoint reports `supported: true`.
  zer4u_import_months:               'ZER4U_IMPORT_MONTHS',
  zolstock_import_months:            'ZOLSTOCK_IMPORT_MONTHS',
  tevanaot_import_months:            'TEVANAOT_IMPORT_MONTHS',
  hypertoy_import_months:            'HYPERTOY_IMPORT_MONTHS',
  newdeli_import_months:             'NEWDELI_IMPORT_MONTHS',
  thestock_import_months:            'THESTOCK_IMPORT_MONTHS',
  superhist_import_months:           'SUPERHIST_IMPORT_MONTHS',
  bigud_import_months:               'BIGUD_IMPORT_MONTHS',
  idan2000_import_months:            'IDAN2000_IMPORT_MONTHS',
  // Data Loader — per-schema kill switch, checked on every load/index call
  // (see services/reload-guard.js). Edited from the Data Loader Configuration tab.
  zer4u_reload_enabled:              'ZER4U_RELOAD_ENABLED',
  newdeli_reload_enabled:            'NEWDELI_RELOAD_ENABLED',
  thestock_reload_enabled:           'THESTOCK_RELOAD_ENABLED',
  hypertoy_reload_enabled:           'HYPERTOY_RELOAD_ENABLED',
  zolstock_reload_enabled:           'ZOLSTOCK_RELOAD_ENABLED',
  tevanaot_reload_enabled:           'TEVANAOT_RELOAD_ENABLED',
  superhist_reload_enabled:          'SUPERHIST_RELOAD_ENABLED',
  bigud_reload_enabled:              'BIGUD_RELOAD_ENABLED',
  idan2000_reload_enabled:           'IDAN2000_RELOAD_ENABLED',
  // GCS folder each schema's loader reads CSVs from (services/gcs-folder.service.js).
  // No real env var backs these today - the fallback names are just for
  // consistency with the rest of this map; the actual default lives in each
  // scripts/reload-*.js as a literal, passed in by the caller.
  zer4u_gcs_folder:                  'ZER4U_GCS_FOLDER',
  newdeli_gcs_folder:                'NEWDELI_GCS_FOLDER',
  thestock_gcs_folder:               'THESTOCK_GCS_FOLDER',
  hypertoy_gcs_folder:               'HYPERTOY_GCS_FOLDER',
  zolstock_gcs_folder:               'ZOLSTOCK_GCS_FOLDER',
  tevanaot_gcs_folder:               'TEVANAOT_GCS_FOLDER',
  superhist_gcs_folder:              'SUPERHIST_GCS_FOLDER',
  bigud_gcs_folder:                  'BIGUD_GCS_FOLDER',
  idan2000_gcs_folder:               'IDAN2000_GCS_FOLDER',
  // Google Drive source folder ID - optional per schema. Only zer4u/hypertoy
  // have one configured today, but the field/mechanism is available to every
  // schema; setting it is what turns on Drive sync for that client.
  zer4u_drive_folder_id:             'ZER4U_DRIVE_FOLDER_ID',
  newdeli_drive_folder_id:           'NEWDELI_DRIVE_FOLDER_ID',
  thestock_drive_folder_id:          'THESTOCK_DRIVE_FOLDER_ID',
  hypertoy_drive_folder_id:          'HYPERTOY_DRIVE_FOLDER_ID',
  zolstock_drive_folder_id:          'ZOLSTOCK_DRIVE_FOLDER_ID',
  tevanaot_drive_folder_id:          'TEVANAOT_DRIVE_FOLDER_ID',
  superhist_drive_folder_id:         'SUPERHIST_DRIVE_FOLDER_ID',
  bigud_drive_folder_id:             'BIGUD_DRIVE_FOLDER_ID',
  idan2000_drive_folder_id:          'IDAN2000_DRIVE_FOLDER_ID',
  // Per-customer LLM keys (task #61) — overrides the shared anthropic_api_key
  // / openai_api_key ("Thinking" / "Talking" module) for one agent at a time,
  // so its spend is 100% attributable to that customer's own key. Falls back
  // to the shared key when unset — every agent without one of these is
  // unaffected, LYBI included (it must never get one here without being
  // asked for explicitly). No real env var backs these; the naming just
  // follows the *_import_months / *_gcs_folder convention above.
  // The scope is the agent's display name lowercased with non-alnum dropped
  // (llm.*.js normalizeScope): "Teva Naot" -> tevanaot, "Real Estate" -> realestate.
  zolstock_anthropic_api_key:        'ZOLSTOCK_ANTHROPIC_API_KEY',
  zolstock_openai_api_key:           'ZOLSTOCK_OPENAI_API_KEY',
  superhist_anthropic_api_key:       'SUPERHIST_ANTHROPIC_API_KEY',
  superhist_openai_api_key:          'SUPERHIST_OPENAI_API_KEY',
  thestock_anthropic_api_key:        'THESTOCK_ANTHROPIC_API_KEY',
  thestock_openai_api_key:           'THESTOCK_OPENAI_API_KEY',
  hypertoy_anthropic_api_key:        'HYPERTOY_ANTHROPIC_API_KEY',
  hypertoy_openai_api_key:           'HYPERTOY_OPENAI_API_KEY',
  tevanaot_anthropic_api_key:        'TEVANAOT_ANTHROPIC_API_KEY',
  tevanaot_openai_api_key:           'TEVANAOT_OPENAI_API_KEY',
  zer4u_anthropic_api_key:           'ZER4U_ANTHROPIC_API_KEY',
  zer4u_openai_api_key:              'ZER4U_OPENAI_API_KEY',
  realestate_anthropic_api_key:      'REALESTATE_ANTHROPIC_API_KEY',
  realestate_openai_api_key:         'REALESTATE_OPENAI_API_KEY',
  bigud_anthropic_api_key:           'BIGUD_ANTHROPIC_API_KEY',
  bigud_openai_api_key:              'BIGUD_OPENAI_API_KEY',
  idan2000_anthropic_api_key:        'IDAN2000_ANTHROPIC_API_KEY',
  idan2000_openai_api_key:           'IDAN2000_OPENAI_API_KEY',
};

// Agent scopes that have their own per-customer LLM keys (see above).
const PER_CUSTOMER_SCOPES = ['zolstock', 'superhist', 'thestock', 'hypertoy', 'tevanaot', 'zer4u', 'realestate', 'bigud', 'idan2000'];

// All known config keys (in display order)
const ALL_KEYS = Object.keys(ENV_FALLBACKS);

// Sensitive keys — value is masked in GET responses
const SENSITIVE_KEYS = new Set([
  'openai_api_key',
  'openai_admin_api_key',
  'anthropic_api_key',
  'anthropic_admin_api_key',
  'gemini_api_key',
  'gcp_billing_service_account_json',
  ...PER_CUSTOMER_SCOPES.flatMap(scope => [`${scope}_anthropic_api_key`, `${scope}_openai_api_key`]),
]);

class ProviderConfigService {
  constructor() {
    this._cache = null;       // Map<key, value> — loaded from DB
    this._cacheLoaded = false;
    this._drizzle = null;
  }

  _getDrizzle() {
    if (!this._drizzle) this._drizzle = db.getDrizzle();
    return this._drizzle;
  }

  /**
   * Load all config values from DB into cache.
   * Called once on first access, then kept hot.
   */
  async _ensureCache() {
    if (this._cacheLoaded) return;
    const rows = await this._getDrizzle().select().from(providerConfig);
    this._cache = new Map(rows.map(r => [r.key, r.value]));
    this._cacheLoaded = true;
  }

  /**
   * Invalidate in-memory cache (forces reload on next access).
   */
  invalidateCache() {
    this._cacheLoaded = false;
    this._cache = null;
  }

  /**
   * Get the effective value for a config key synchronously from in-memory cache.
   * Returns null if cache is not yet loaded (before first async get/list call).
   * Priority: DB value > env variable > null
   */
  getCached(key) {
    const dbValue = this._cache?.get(key);
    if (dbValue !== undefined && dbValue !== null && dbValue !== '') {
      return dbValue;
    }
    const envKey = ENV_FALLBACKS[key];
    return envKey ? (process.env[envKey] || null) : null;
  }

  /**
   * Get the effective value for a config key.
   * Priority: DB value > env variable > null
   */
  async get(key) {
    await this._ensureCache();
    const dbValue = this._cache?.get(key);
    if (dbValue !== undefined && dbValue !== null && dbValue !== '') {
      return dbValue;
    }
    const envKey = ENV_FALLBACKS[key];
    return envKey ? (process.env[envKey] || null) : null;
  }

  /**
   * Get the effective value for a key, preferring a per-customer override.
   *
   * `scope` is a lowercased, alnum-only agent slug (e.g. 'zolstock'). Looks
   * up `<scope>_<baseKey>` first (task #61's per-customer keys); falls back
   * to the plain `baseKey` when there is no scope, no `<scope>_<baseKey>`
   * entry in ENV_FALLBACKS at all, or it resolves to nothing. This is what
   * makes the feature additive: a customer nobody has set up a key for gets
   * exactly the old shared-key behavior.
   */
  getScopedCached(baseKey, scope) {
    if (scope) {
      const scopedKey = `${scope}_${baseKey}`;
      if (ENV_FALLBACKS[scopedKey]) {
        const value = this.getCached(scopedKey);
        if (value) return value;
      }
    }
    return this.getCached(baseKey);
  }

  /**
   * Get multiple keys at once.
   * Returns { key: value } map with effective values.
   */
  async getMany(keys) {
    await this._ensureCache();
    const result = {};
    for (const key of keys) {
      result[key] = await this.get(key);
    }
    return result;
  }

  /**
   * Describe a single key: effective value + where it came from.
   * Returns { supported, value, source } where source is 'db' | 'env' | 'default'.
   * `supported` is false for keys not in the whitelist (set() would reject them).
   */
  async describe(key) {
    if (!ALL_KEYS.includes(key)) {
      return { supported: false, value: null, source: 'default' };
    }
    await this._ensureCache();
    const dbValue = this._cache?.get(key) ?? null;
    if (dbValue !== null && dbValue !== '') {
      return { supported: true, value: dbValue, source: 'db' };
    }
    const envKey = ENV_FALLBACKS[key];
    const envValue = envKey ? (process.env[envKey] || null) : null;
    if (envValue) return { supported: true, value: envValue, source: 'env' };
    return { supported: true, value: null, source: 'default' };
  }

  /**
   * List all config keys with their sources and masked values (for admin UI).
   */
  async list() {
    await this._ensureCache();
    return ALL_KEYS.map(key => {
      const dbValue = this._cache?.get(key) ?? null;
      const envKey = ENV_FALLBACKS[key];
      const envValue = envKey ? (process.env[envKey] || null) : null;
      const effectiveValue = (dbValue !== null && dbValue !== '') ? dbValue : envValue;

      return {
        key,
        source: (dbValue !== null && dbValue !== '') ? 'db' : (envValue ? 'env' : 'not_set'),
        isSet: !!effectiveValue,
        maskedValue: effectiveValue ? this._mask(key, effectiveValue) : null,
      };
    });
  }

  /**
   * Set a config key in the DB and update in-memory cache immediately.
   * LLM services will pick up the new key on the very next call.
   */
  async set(key, value) {
    if (!ALL_KEYS.includes(key)) {
      throw new Error(`Unknown config key: ${key}`);
    }

    const drizzle = this._getDrizzle();
    await drizzle
      .insert(providerConfig)
      .values({ key, value: value || null })
      .onConflictDoUpdate({
        target: providerConfig.key,
        set: { value: value || null, updatedAt: new Date() },
      });

    // Update in-memory cache directly — no DB re-read needed
    if (this._cacheLoaded && this._cache) {
      if (value) {
        this._cache.set(key, value);
      } else {
        this._cache.delete(key);
      }
    } else {
      // Cache not yet loaded — force reload on next access
      this.invalidateCache();
    }
  }

  /**
   * Delete a DB override for a key (falls back to env var).
   */
  async delete(key) {
    const drizzle = this._getDrizzle();
    await drizzle.delete(providerConfig).where(eq(providerConfig.key, key));

    // Remove from in-memory cache directly
    if (this._cacheLoaded && this._cache) {
      this._cache.delete(key);
    } else {
      this.invalidateCache();
    }
  }

  /**
   * Pre-load cache from DB. Call once on server startup so getCached()
   * is always ready before the first LLM request.
   */
  async initialize() {
    await this._ensureCache();
  }

  /**
   * Mask a sensitive value for display: show first 4 + last 4 chars.
   */
  _mask(key, value) {
    if (!SENSITIVE_KEYS.has(key)) return value;
    if (key === 'gcp_billing_service_account_json') {
      return '[JSON key uploaded]';
    }
    if (value.length <= 8) return '****';
    return value.slice(0, 4) + '****' + value.slice(-4);
  }
}

module.exports = new ProviderConfigService();

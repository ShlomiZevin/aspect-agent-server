/**
 * Database client — the platform's own pool (services/db.pg, agents_platform_db), with a
 * Drizzle instance that knows this tool's schema (tables in the Postgres schema `am2`).
 * Created on first use, because the platform pool is initialised in startServer().
 */
const { drizzle } = require('drizzle-orm/node-postgres');
const platformDb = require('../../services/db.pg');
const schema = require('./schema');

let instance = null;
function getDb() {
    if (instance) return instance;
    if (!platformDb.pool) throw new Error('Database not initialized');
    instance = drizzle(platformDb.pool, { schema });
    return instance;
}

/** Same surface as the original `db`: db.select(), db.insert(), db.transaction() … */
const db = new Proxy({}, {
    get(_target, key) {
        const d = getDb();
        const value = d[key];
        return typeof value === 'function' ? value.bind(d) : value;
    },
});

module.exports = { db };

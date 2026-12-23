/**
 * The management center's session token (task #985). Since #1027 it is the
 * one sign-in token of Lybi — the Builder uses it too — and lives in
 * access/session.js. This name stays for the management center's callers.
 */

module.exports = require('../../access/session');

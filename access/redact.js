/**
 * A URL, path or message as it may be logged, stored or shown: keys are
 * shortened to their public id, tickets and tokens removed. Everything that
 * records a request's address goes through here.
 */
function redact(text) {
  return String(text ?? '')
    .replace(/(lybi_(?:mcp|svc)_[a-z0-9]{12})_[0-9a-f]+/gi, '$1_…')
    // Anything else in the key's place (a mistyped key is still most of a key).
    .replace(/(\/builder\/mcp\/k\/)(?!lybi_mcp_[a-z0-9]{12}_…)[^/?#\s"']+/gi, '$1…')
    .replace(/([?&]ticket=)[^&#\s"']+/gi, '$1…');
}

/** A segment that says WHAT is called: a plain word, or a Builder object's own id. */
const KEPT = /^(?:[a-z]+(?:-[a-z]+)*|(?:agent|crew|ver|project|ws)_[a-z0-9]+)$/i;

/**
 * The shape of a path, for keeping: anything that could name a person or
 * their conversation (a number, an account id, a key, a file name) becomes
 * ":id". The account id of a V1 address is dropped whatever it looks like.
 */
redact.shape = function shape(p) {
  return String(p ?? '').split('?')[0].split('/').map((s, i, all) => {
    if (s === '') return s;
    if (i > 0 && /^user$/i.test(all[i - 1])) return ':id';
    return KEPT.test(s) ? s : ':id';
  }).join('/').replace(/\/builder\/mcp\/k\/[^/]+/i, '/builder/mcp');
};

module.exports = redact;

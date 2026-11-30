/**
 * A URL, path or message as it may be logged, stored or shown: keys are
 * shortened to their public id, tickets and tokens removed. Everything that
 * records a request's address goes through here.
 */
module.exports = function redact(text) {
  return String(text ?? '')
    .replace(/(lybi_(?:mcp|svc)_[a-z0-9]{12})_[0-9a-f]+/gi, '$1_…')
    // Anything else in the key's place (a mistyped key is still most of a key).
    .replace(/(\/builder\/mcp\/k\/)(?!lybi_mcp_[a-z0-9]{12}_…)[^/?#\s"']+/gi, '$1…')
    .replace(/([?&]ticket=)[^&#\s"']+/gi, '$1…');
};

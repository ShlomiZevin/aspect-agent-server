/** Fetch + text helpers the readers share. */

const UA = 'Mozilla/5.0 (compatible; LybiLiveData/1.0; +https://lybi.ai)';
const TIMEOUT_MS = 20000;
const MAX_BYTES = 3 * 1024 * 1024;

async function fetchText(url, { accept } = {}) {
  let r;
  try {
    r = await fetch(url, {
      headers: { 'user-agent': UA, accept: accept || 'application/rss+xml, application/xml, text/xml, application/json, */*' },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const why = err.name === 'TimeoutError' ? `no answer in ${TIMEOUT_MS / 1000}s` : (err.cause && err.cause.code) || err.message;
    throw new Error(`could not reach it (${why})`);
  }
  if (!r.ok) throw new Error(`it answered ${r.status}${r.status === 403 ? ' (the site blocks automatic readers)' : ''}`);
  const body = await r.text();
  if (body.length > MAX_BYTES) throw new Error(`the answer is too big (${Math.round(body.length / 1024)} KB)`);
  return body;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** HTML / entities out, whitespace folded. Entities twice: feeds double-encode (&amp;#8226;). */
function cleanText(s) {
  return decodeEntities(decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')))
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

module.exports = { fetchText, cleanText, UA };

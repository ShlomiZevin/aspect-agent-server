/**
 * Readers — the ways a source can take information in. A type (e.g.
 * news-digest) lists inputs; each input names its reader by `kind`.
 * A new kind = one file here + one line below.
 *
 * read({ input, since, maxItems }) → { items: [{source,title,link,summary,publishedAt}], facts?: [string], inFeed }
 * Throws with a short sentence ("it answered 403 (…)") on failure — the
 * executor puts it on the input's status and in the run log.
 */
const READERS = [require('./rss'), require('./bankOfIsrael')];
const BY_ID = new Map(READERS.map(r => [r.id, r]));

const getReader = kind => BY_ID.get(kind) || null;
const readerIds = () => READERS.map(r => r.id);
const describeReaders = () => READERS.map(r => ({ id: r.id, label: r.label, needsUrl: r.needsUrl }));

module.exports = { getReader, readerIds, describeReaders };

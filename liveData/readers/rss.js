/**
 * Reader "rss" — one RSS / Atom feed. Items newer than the lookback window,
 * newest first, at most maxItems.
 */
const xml2js = require('xml2js');
const { fetchText, cleanText } = require('./http');

const first = v => (Array.isArray(v) ? v[0] : v);
/** All text inside a parsed node — a description that carries raw (unescaped) HTML arrives as child elements. */
function allText(x) {
  if (x === undefined || x === null) return '';
  if (typeof x === 'string') return x;
  if (Array.isArray(x)) return x.map(allText).join(' ');
  if (typeof x === 'object') return Object.entries(x).filter(([k]) => k !== '$').map(([, v]) => allText(v)).join(' ');
  return String(x);
}
const text = v => {
  const x = first(v);
  if (x === undefined || x === null) return '';
  if (typeof x === 'string') return x;
  if (typeof x === 'object') return x._ || x.href || (x.$ && x.$.href) || allText(x);
  return String(x);
};

function itemsOf(doc) {
  if (doc.rss && doc.rss.channel) {
    const ch = first(doc.rss.channel);
    return (ch.item || []).map(it => ({
      title: text(it.title),
      link: text(it.link) || text(it.guid),
      summary: text(it.description),
      publishedAt: text(it.pubDate) || text(it['dc:date']),
    }));
  }
  if (doc.feed) {
    return (doc.feed.entry || []).map(it => {
      const links = Array.isArray(it.link) ? it.link : [it.link];
      const alt = links.find(l => l && l.$ && (!l.$.rel || l.$.rel === 'alternate')) || links[0];
      return {
        title: text(it.title),
        link: alt && alt.$ ? alt.$.href : text(alt),
        summary: text(it.summary) || text(it.content),
        publishedAt: text(it.published) || text(it.updated),
      };
    });
  }
  if (doc['rdf:RDF']) {
    return (doc['rdf:RDF'].item || []).map(it => ({
      title: text(it.title), link: text(it.link), summary: text(it.description), publishedAt: text(it['dc:date']),
    }));
  }
  throw new Error('not an RSS or Atom feed');
}

module.exports = {
  id: 'rss',
  label: 'RSS feed',
  needsUrl: true,
  async read({ input, since, maxItems }) {
    if (!/^https?:\/\//i.test(input.url || '')) throw new Error('the feed has no http(s) address');
    const body = await fetchText(input.url);
    // Strict first; a sloppy feed gets the lenient parser (which uppercases
    // names — folded back to lowercase so both look the same).
    let doc;
    try {
      doc = await xml2js.parseStringPromise(body, { explicitArray: true });
    } catch {
      const lower = name => name.toLowerCase();
      try {
        doc = await xml2js.parseStringPromise(body, { explicitArray: true, strict: false, tagNameProcessors: [lower], attrNameProcessors: [lower] });
      } catch (err) {
        throw new Error(`the answer is not a feed (${err.message.split('\n')[0]})`);
      }
    }
    const all = itemsOf(doc)
      .map(it => {
        const t = Date.parse(it.publishedAt);
        return {
          source: input.name,
          title: cleanText(it.title).slice(0, 300),
          link: String(it.link || '').trim().replace(/#utm_source=RSS$/i, ''),
          summary: cleanText(it.summary).slice(0, 400),
          publishedAt: Number.isFinite(t) ? new Date(t).toISOString() : null,
        };
      })
      .filter(it => it.title);
    const fresh = all
      .filter(it => !it.publishedAt || Date.parse(it.publishedAt) >= since.getTime())
      .sort((a, b) => String(b.publishedAt || '').localeCompare(String(a.publishedAt || '')))
      .slice(0, maxItems);
    return { items: fresh, inFeed: all.length };
  },
};

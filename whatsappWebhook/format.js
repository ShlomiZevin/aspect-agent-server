/**
 * Markdown → WhatsApp's own formatting (#1037). Models write Markdown;
 * WhatsApp shows it raw ("**Lybi**"), so every text we send goes through
 * toWhatsApp() in meta.sendText (before rtl()).
 *
 *   **bold** / __bold__   → *bold*         ~~strike~~ → ~strike~
 *   *italic* / _italic_   → _italic_       `code`, ``` blocks ``` → unchanged
 *   - / * / + / • item    → • item         1. item → unchanged
 *   # Heading             → *Heading*      [text](url) → text: url
 *   tables                → one plain line per row, cells joined by " · "
 *   > quote               → unchanged (WhatsApp shows quotes)
 *   --- rules, HTML tags  → dropped (<br> → a new line)
 */
const BOLD = '\uE000';    // placeholders, so bold and italic never clash
const CODE = '\uE001';

function inline(s) {
  return s
    .replace(/!?\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (_, text, url) => {
      const t = text.trim();
      return !t || t === url ? url : `${t}: ${url}`;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(?:b|strong)>/gi, BOLD)
    .replace(/<\/?(?:i|em)>/gi, '_')
    .replace(/<\/?(?:s|del|strike)>/gi, '~')
    .replace(/<\/?(?:u|p|div|span|small|sup|sub)\b[^>]*>/gi, '')
    .replace(/(\*\*\*|___)(?!\s)([^\n]+?)(?<!\s)\1/g, `${BOLD}_$2_${BOLD}`)
    .replace(/(\*\*|__)(?!\s)([^\n]+?)(?<!\s)\1/g, `${BOLD}$2${BOLD}`)
    .replace(/(^|[^*\w])\*(?![\s*])([^*\n]+?)(?<![\s*])\*(?![*\w])/g, '$1_$2_')
    .replace(/~~(?!\s)([^\n]+?)(?<!\s)~~/g, '~$1~')
    .replace(/\\([\\*_~`#[\]()>|+\-.!])/g, '$1');
}

function toWhatsApp(text) {
  const codes = [];
  const keep = s => `${CODE}${codes.push(s) - 1}${CODE}`;
  let s = String(text).replace(/\r\n?/g, '\n')
    .replace(/```[\s\S]*?```/g, keep)          // blocks first, then inline code
    .replace(/`[^`\n]+`/g, keep);

  const out = [];
  for (const line of s.split('\n')) {
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) continue;                       // --- / *** rule
    if (/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line)) continue;  // table separator
    let l = line;
    const heading = l.match(/^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/);
    if (heading) {
      const inner = inline(heading[1]).split(BOLD).join('');
      out.push(inner ? `*${inner}*` : '');
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(l)) {                                                // table row
      l = l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim()).filter(Boolean).join(' · ');
    }
    l = l.replace(/^(\s*)[-*+•]\s+/, '$1• ');                                   // '> quote' stays: WhatsApp shows quotes
    out.push(inline(l).replace(/[ \t]+$/, ''));                                     // Markdown's "  " line breaks
  }
  return out.join('\n')
    .split(BOLD).join('*')
    .replace(new RegExp(`${CODE}(\\d+)${CODE}`, 'g'), (_, i) => codes[Number(i)])
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

module.exports = { toWhatsApp };

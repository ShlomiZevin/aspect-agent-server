/**
 * Reader "bank-of-israel" — the Bank of Israel's public API (free, no key):
 * representative exchange rates and the policy interest rate. Gives FACTS
 * (lines), not news items.
 */
const { fetchText } = require('./http');

const API = 'https://boi.org.il/PublicApi';
const CURRENCIES = ['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'CNY'];

const pct = n => `${n > 0 ? '+' : ''}${n.toFixed(2)}%`;
const day = iso => (iso ? String(iso).slice(0, 10) : '?');

module.exports = {
  id: 'bank-of-israel',
  label: 'Bank of Israel (exchange rates + interest rate)',
  needsUrl: false,
  async read() {
    const [fxRaw, rateRaw] = await Promise.all([
      fetchText(`${API}/GetExchangeRates`, { accept: 'application/json' }),
      fetchText(`${API}/GetInterest`, { accept: 'application/json' }),
    ]);
    let fx; let rate;
    try { fx = JSON.parse(fxRaw); rate = JSON.parse(rateRaw); } catch { throw new Error('the Bank of Israel answered something that is not JSON'); }
    const rates = (fx.exchangeRates || []).filter(r => CURRENCIES.includes(r.key));
    if (!rates.length || typeof rate.currentInterest !== 'number') throw new Error('the Bank of Israel answer has no rates in it');
    const facts = [
      `Bank of Israel interest rate: ${rate.currentInterest}% (last decision published ${day(rate.lastPublishedDate)}, next decision ${day(rate.nextInterestDate)})`,
      ...rates.map(r => `Representative rate ${r.unit > 1 ? `${r.unit} ` : ''}${r.key}: ₪${r.currentExchangeRate} (${pct(Number(r.currentChange) || 0)} vs. the previous rate, published ${day(r.lastUpdate)})`),
    ];
    return { items: [], facts, inFeed: rates.length + 1 };
  },
};

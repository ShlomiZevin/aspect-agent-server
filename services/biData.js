/**
 * Does this environment hold the BI customers' data?
 *
 * The BI pools (db.zer4u and everything built on it) fall back to the
 * platform's own database when no data database is configured. On a Lybi
 * environment that would point SQL written by a caller or by a model at the
 * platform's own tables: conversations, people, keys.
 *
 * BI_DATA unset (Aspect, Freeda, a local run): as always.
 * BI_DATA=off (a Lybi environment): no BI pool exists. Whatever asks for one
 * gets `refusingPool`, and the routes that run SQL answer 404.
 */

function off() {
  const v = process.env.BI_DATA || '';
  // A typo must not quietly open it.
  if (v && v !== 'off') throw new Error('BI_DATA must be "off" or not set at all');
  return v === 'off';
}

function refused() {
  const err = new Error('There is no BI data in this environment.');
  err.status = 404;
  err.code = 'no_bi_data';
  return err;
}

/** The shape callers use of a pg Pool; every use of it is refused. */
function refusingPool() {
  return {
    options: {},
    totalCount: 0, idleCount: 0, waitingCount: 0,
    on() { return this; },
    once() { return this; },
    removeListener() { return this; },
    query(...args) {
      const cb = args[args.length - 1];
      if (typeof cb === 'function') return cb(refused());
      return Promise.reject(refused());
    },
    connect(cb) {
      if (typeof cb === 'function') return cb(refused());
      return Promise.reject(refused());
    },
    async end() {},
  };
}

/** Express: these addresses do not exist where there is no BI data. */
function only(req, res, next) {
  return off() ? res.status(404).json({ error: 'Not found' }) : next();
}

module.exports = { off, refused, refusingPool, only };

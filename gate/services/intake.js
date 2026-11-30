/**
 * Lybi Gate — what comes in from the bank (a push with a key, a file, a bank
 * API's answer): it is checked and counted. NOTHING of it is saved, and the
 * log gets counts only: a file without a header row has customer values where
 * its field names should be, and a file's name or a reference can hold one too.
 *
 * What an agent may do with a field is its field setup (#1022), the one place
 * for it. Until Gate is connected to agents nothing here has an agent or a
 * customer, so there is nothing to apply and nowhere to save. The link will
 * hand these records to the field setup's `accept` (source 'gate').
 */

class IntakeError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const MAX_RECORDS = 500;
const MAX_FIELDS = 100;

/** A list of objects, or an IntakeError. The messages never quote what came in. */
function checkRows(rows) {
  if (!Array.isArray(rows) || !rows.length) throw new IntakeError(400, 'no_records', 'send { records: [ {...}, ... ] } with at least one record');
  if (rows.length > MAX_RECORDS) throw new IntakeError(413, 'too_many', `at most ${MAX_RECORDS} records per call`);
  rows.forEach((r, i) => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw new IntakeError(400, 'bad_record', `record ${i + 1} is not an object`);
    const n = Object.keys(r).length;
    if (!n) throw new IntakeError(400, 'bad_record', `record ${i + 1} has no fields`);
    if (n > MAX_FIELDS) throw new IntakeError(400, 'bad_record', `record ${i + 1} has more than ${MAX_FIELDS} fields`);
  });
  return rows;
}

/**
 * Check a batch. `saved` is always false: the caller is told so, and must not
 * read "accepted" as "kept".
 * @returns {{ accepted: number, fields: number, saved: false }} fields = how many different names
 */
function receive(rows) {
  const list = checkRows(rows);
  return { accepted: list.length, fields: new Set(list.flatMap(r => Object.keys(r))).size, saved: false };
}

module.exports = { IntakeError, receive };

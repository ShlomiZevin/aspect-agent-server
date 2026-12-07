const { ZodError } = require('zod');
class HttpError extends Error {
    status;
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}
const notFound = (what) => new HttpError(404, `${what} לא נמצא`);
/** Wrap async handlers; req.user is guaranteed by requireAuth. */
const h = (fn) => (req, res, next) => { fn(req, res).then(r => { if (r !== undefined && !res.headersSent)
    res.json(r); }).catch(next); };
const body = (schema, req) => schema.parse(req.body);
function errorHandler(err, _req, res, _next) {
    if (err instanceof ZodError)
        return res.status(400).json({ error: 'קלט לא תקין', details: err.issues });
    const status = err.status || 500;
    if (status >= 500)
        console.error(err);
    res.status(status).json({ error: status >= 500 ? 'שגיאת שרת' : err.message });
}
const toCsv = (rows) => '﻿' + rows.map(r => r.map(v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }).join(',')).join('\n');

module.exports = { HttpError, notFound, h, body, errorHandler, toCsv };

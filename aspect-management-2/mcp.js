/**
 * "Your own AI" — the tool as an MCP server, so a person can run it by talking to Claude Code,
 * Codex, Claude.ai / Desktop or ChatGPT instead of clicking through screens.
 *
 *   GET  /mcp-link          (signed in)  this person's link + the prompts the UI hands out
 *   GET  /mcp/:key          the guide as text (for AI tools that fetch a URL)
 *   POST /mcp/:key          MCP Streamable HTTP, stateless (a fresh server per request)
 *
 * The key is a personal one (auth/session.js signMcpKey): it acts as that user, with exactly their
 * permissions, and dies with them — switching the user off cuts it on the next call. Same model as
 * Otto's door (otto/routes/mcp.routes.js), whose plumbing this follows.
 *
 * What it can do = everything the person can do in the UI:
 * - the assistant's own tools (ai/tools.js): the reads, and create_task / update_task / log_time /
 *   create_lead with Hebrew-friendly name matching. Here a write runs at once — the person's AI is
 *   the one talking to them, and the guide tells it to confirm anything destructive first;
 * - `lookup` (names → ids) and `api`: any call of the tool's own REST API, as this user, against
 *   the catalogue in the guide. Every permission check, validation and audit line is the API's own.
 */
const express = require('express');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { loadUser, signMcpKey, verifyMcpKey, signSession, requireAuth } = require('./auth/session');
const { can, scopeFor } = require('./auth/rbac');
const { snapshot } = require('./services/snapshot');
const { db } = require('./db/client');
const { users } = require('./db/schema');
const m = require('./services/metrics');
const { TOOLS } = require('./ai/tools');
const { TASK_STATUSES, PRIORITIES, ACTIVITY_TYPES } = require('./services/actions');

const router = express.Router();

/** The site people use. Hosting proxies /api/management-2/mcp/** to this service (client
 *  scripts/firebase-aspect-config.cjs), so the link never shows the backend's address. */
const APP_ORIGIN = process.env.CLIENT_APP_ORIGIN || 'https://aspect-agents.web.app';
const NAME = 'aspect-management';

function publicOrigin(req) {
    const host = String(req.get('host') || '');
    return /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? `${req.protocol}://${host}` : APP_ORIGIN;
}
const linkFor = (req, userId) => `${publicOrigin(req)}/api/management-2/mcp/${signMcpKey(userId)}`;
const sendText = (res, body, status = 200) => res.status(status).type('text/plain; charset=utf-8').send(body);

/* ---------- the prompts the UI hands out (one per AI app) ---------- */

function prompts(link) {
    const after = 'אחרי זה תגיד לי בדיוק מה לעשות (למשל לסגור ולפתוח אותך מחדש), ואז תבדוק שהחיבור עובד: תביא לי תמונת מצב קצרה של החברה.';
    return {
        claudeCode: `תחבר את עצמך לכלי הניהול של Aspect (שרת MCP). תריץ את הפקודה הזאת:

claude mcp add --transport http --scope user ${NAME} ${link}

${after}
מעכשיו, כשאני מבקש משהו על לקוחות, פרויקטים, משימות, דיווח שעות, עובדים או מכירות, תעבוד דרך הכלים של ${NAME}.`,
        codex: `תחבר את עצמך לכלי הניהול של Aspect (שרת MCP). תריץ את הפקודה הזאת:

codex mcp add ${NAME} --url ${link}

אם הפקודה לא מוכרת בגרסה שלך, תוסיף לקובץ ~/.codex/config.toml את השורות האלה:

[mcp_servers.${NAME}]
url = "${link}"

${after}
מעכשיו, כשאני מבקש משהו על לקוחות, פרויקטים, משימות, דיווח שעות, עובדים או מכירות, תעבוד דרך הכלים של ${NAME}.`,
        link,
    };
}

/* ---------- the guide: server instructions + GET page ---------- */

const API_CATALOGUE = `## The api tool — every call the tool's own screens make
Paths are relative to the tool (e.g. "/customers"). Ids come from \`lookup\` or from earlier results.
Dates are YYYY-MM-DD, months YYYY-MM. Text values are Hebrew and must be sent exactly as listed.

Reading (GET)
- /me — who I am and my permissions
- /dashboard/cockpit?dept=<department name>&emp=<employee id> — management dashboard: header counts, hours this week / last week / month per person (dept/emp narrow the hours part),
  active projects with budget burn and next milestone, the next 14 days, late tasks, money (finance), over-budget projects and hour banks, insights, sales reminders (sales)
- /portal — my own page: all my open tasks most urgent first, alerts (late / due soon / missing hours / over estimate), my projects, my hours, what waits for my approval
- /customers, /customers/<id>        /projects, /projects/<id>        /partners — the sales channels (who a customer came through)
- /tasks?view=open|mine|team|late|critical|waiting_customer|waiting_management|unassigned|stale|done|all&customerId=&projectId=&ownerId=&priority=&status=&q=<text>
- /tasks/<id> — with comments and history
- /time?employeeId=<id or me>&from=&to=&status=pending|approved|rejected&projectId= — hour reports
- /time/report?month=YYYY-MM&groupBy=customer|partner|project|employee|task|type (with a 4-month trend)        /time/controls — missing/duplicate reports        /time/banks — hour banks (remaining, monthly pace)
- /me/week?employeeId=&date= — a person's week: hours vs their weekly target        /report/options?employeeId= — what the quick report screen offers
- /employees, /employees/<id>        /resources/recommendations — who is free for what
- /finance/profitability — by project, by customer, by partner        /audit?limit=300 — who did what
- /sales/leads — each with its next step and its activity log        /sales/opportunities        /sales/quotations
- /admin/users — people, their card, role and login        /admin/permissions — what each role may do        /admin/access-requests — people who tried to sign in but have no user yet
- /export/tasks.csv (same filters as /tasks) | time.csv?month=YYYY-MM | customers.csv | projects.csv — a CSV (text)

Changing (POST = new, PATCH = change some fields, DELETE = remove)
- POST /customers {name, engagementModel, partnerId? (a /partners id; left out = the default, direct channel), industry?, status?, accountManagerId?, sla?, products?: [..], notes?, rate?, monthly?, bank? (finance), contact?: {name, role?, email?} | null}
  engagementModel: פרויקט | בנק שעות | ריטיינר | SaaS | פנימי        status: פעיל | בסיכון | לא פעיל | פנימי
- DELETE /customers/<id> — only when nothing points at it (409 otherwise: set "לא פעיל")
- PATCH /customers/<id> {any of the above}
- POST /projects {name, customerId, type, description?, pmId?, startDate?, endDate?, status?, progress? 0-100, team?: [employeeId], price?, costBudget?, hoursBudget?}
  status: טרם התחיל | בתכנון | בביצוע | ממתין ללקוח | ממתין לגורם פנימי | בבדיקות | לקראת עלייה לאוויר | הושלם | מוקפא | בוטל
- PATCH /projects/<id> {any of the above}        DELETE /projects/<id> — only when it has no hours, tasks or revenue (409 otherwise: set "בוטל")
- POST /projects/<id>/milestones {name, dueDate, billingAmount?}        PATCH /milestones/<id> {name?, dueDate?, done?}
- POST /tasks {title, description?, customerId?, projectId?, ownerId?, priority?, status?, startDate?, dueDate?, estimateHours?, percent?, blockers?, billable?, category?, participants?: [employeeId], dependsOn?: [taskId]}
  status: ${TASK_STATUSES.join(' | ')}        priority: ${PRIORITIES.join(' | ')}
- PATCH /tasks/<id> {any of the above, comment?}        POST /tasks/<id>/comments {body}
- POST /tasks/bulk-assign {taskIds: [..], ownerId}        DELETE /tasks/<id>
- POST /time {date, hours (or startTime+endTime "HH:MM"), description, taskId? | projectId? | customerId?, activityType?, billable?, employeeId?}
  activityType: ${ACTIVITY_TYPES.join(' | ')}
- PATCH /time/<id> {any of the above}        DELETE /time/<id>
- POST /time/decide {ids: [..], decision: approved|rejected, note?} — approve/reject hour reports
- POST /time/remind {employeeIds?: [..], weekStart?} — remind whoever did not complete the week (default: last week, everyone missing) → {sent, names, skipped}
- POST /time/locks/<YYYY-MM> — lock a month        DELETE /time/locks/<YYYY-MM> — reopen it
- POST /finance/revenue {customerId, projectId?, month, amount, kind}
- POST /sales/leads {company, contact?, industry?, source?, need?, potential?, interest?, status?, nextActionType?, nextAction?, nextActionDue?, nextActionTime? "HH:MM", nextStage?, notes?, ownerId?, products?, lastActivityAt?}        PATCH /sales/leads/<id>        DELETE /sales/leads/<id> (409 if it has a deal)
  status and nextStage: ליד חדש | נוצר קשר | בתהליך בירור צרכים | פגישה ראשונית | הדגמת מערכת | אפיון ראשוני | הועברה הצעת מחיר | משא ומתן | זכייה | הפסד | מוקפא
  nextActionType: שיחת טלפון | פגישה | הדגמה | שליחת חומרים | הצעת מחיר | מייל | Follow-up | אחר        nextStage = where the lead moves if the next step succeeds
- POST /sales/leads/<id>/activities {type, note?, date?, stage?, next: {type, action?, due, time?, stage?} or null} — something was DONE on a lead:
  logs it, moves the lead to \`stage\` and sets the next step, in one call. \`type\` as nextActionType. Ask for the next step if they did not say; null = there is none.
- POST /sales/opportunities {name, stage, leadId?, customerId?, product?, setupAmount?, mrr?, probability?, expectedClose?, nextAction?, blockers?, competitors?, lostReason?, lastActivityAt?}        PATCH /sales/opportunities/<id>        DELETE /sales/opportunities/<id> (409 if it has a quote)
  stage: בתהליך בירור צרכים | פגישה ראשונית | הדגמת מערכת | אפיון ראשוני | הועברה הצעת מחיר | משא ומתן | זכייה | הפסד
- POST /sales/quotations {opportunityId?, items: [{desc, qty, price, recurring}], notes?}        PATCH /sales/quotations/<id> {items?, notes?, status?: טיוטה|נשלחה|אושרה|נדחתה, opportunityId?}
  POST /sales/quotations/<id>/version — a new version        /approve — approve it        /convert — turn the won quote into a customer + project        /outcome {result: won|lost} — a sent quote was won or lost (moves its deal too)
- POST /admin/people {name, email, title?, systemRole?, password?, department?, managerId?, startDate?, hoursPerWeek?, fte? 1-100, skills?: [..], costPerHour?, billRate?} — a new person with a login; the answer holds the password ONCE. Cost and billRate need finance permission
- PATCH /admin/employees/<employeeId> {name?, title?, department?, managerId?, startDate?, hoursPerWeek?, fte?, skills?, systemRole?, costPerHour?, billRate?, active?} — edit a person's card; a new cost applies from today on
- PUT /admin/employees/<employeeId>/email {email} — change a person's sign-in email (a new login, password shown ONCE)        DELETE /admin/employees/<employeeId> — only when nothing points at them (409 otherwise: set active false)
- DELETE /admin/users/<id> — remove a login, keep the employee        DELETE /admin/access-requests/<id> — dismiss a sign-in request
- POST /admin/import/employees {rows: [{name, title?, department?, manager?, startDate?, fte?, hoursPerWeek?, role?, costPerHour?, billRate?, skills?, email?}]}        POST /admin/import/customers {rows: [{name, partner?, industry?, status?, model?, rate?, monthly?, bank?, accountManager?, contactName?, contactRole?, contactEmail?, products?, notes?}]} — bulk add/update by name
  systemRole: ceo | admin | dept | pm | emp | finance | sales
- PATCH /admin/users/<id> {active?: false|true, systemRole?, extraPermissions?, deniedPermissions?}        POST /admin/users/<id>/password {password?} — a new password (shown once)
- POST /admin/partners {name}        PATCH /admin/partners/<id> {name?, isDirect?: true = the default channel}        POST /admin/partners/<id>/up — move up (top = default)        DELETE /admin/partners/<id> — its customers move to the default channel
- PUT /admin/roles/<role> {permissions: [..]} — what a role may do

How "delete" works here (the screens do the same):
- a customer: PATCH status "לא פעיל" (DELETE only works when nothing points at it)        a project: PATCH status "בוטל" (same)
- a person: PATCH /admin/users/<id> {active: false} — they can no longer sign in; their hours and tasks stay
- a lead / deal: DELETE works only without a deal / quote; otherwise move it to הפסד
- a task: DELETE /tasks/<id> (if hours were reported on it, it is closed instead)        an hour report: DELETE /time/<id>`;

function guide(u, { forFetch = false } = {}) {
    return `# Aspect Management — ${u.name}'s company management tool

You are connected to Aspect's management tool (customers, projects, tasks, hour reports, people and load,
profitability, sales) as ${u.name} (role ${u.role}). Everything you do here is done as this person, with
exactly their permissions, and is written to the tool's audit log. Today is ${m.today()}.
Permissions: ${u.permissions.join(', ')}.

## How to work
- Speak the person's language (Hebrew if they write Hebrew). They are not technical: no ids, JSON or
  tool names in your answers — say what you found or did in plain words, briefly.
- The data is Hebrew. Statuses, priorities and types must be sent exactly as listed below.
- Start with the named tools: company_overview, find_tasks, list_projects, customer_360, hours_report,
  profitability, employee_load, timesheet_compliance, sales_pipeline to read; log_time, create_task,
  update_task, create_lead to write. They take names ("the Shufersal project", "me"), not ids.
- Everything else — customers, projects, milestones, people, approvals, quotes, deleting — goes through
  the \`api\` tool with the calls listed below. Get ids with \`lookup\` first.
- Just do everyday things (report hours, add a task, update a status) and then say what you did.
- ASK FIRST, saying exactly what will happen, before anything that removes something or reaches other
  people: deleting a task or an hour report, switching a person off, approving or rejecting hours,
  locking a month, changing permissions, removing a partner, converting a quote.
- If something is unclear (two projects with that name, no hours given), ask one short question.
- When you create a person, the answer holds their password once: tell the person to pass it on.
- An error comes back as a sentence (often Hebrew): read it, fix the request, or tell the person.
${forFetch ? `
This page is the guide. The same link is an MCP server (Streamable HTTP): connect to it as one
(Claude Code: \`claude mcp add --transport http ${NAME} <this link>\`; Codex: \`codex mcp add ${NAME} --url <this link>\`)
to get the tools named here.
` : ''}
${API_CATALOGUE}
`;
}

/* ---------- tools ---------- */

const RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

function toolList() {
    return [
        { name: 'guide', title: 'How to use this tool', description: 'The full guide: how to work here, and every call the api tool accepts. Read it if you have not seen the server instructions.', inputSchema: { type: 'object', properties: {} }, annotations: RO },
        { name: 'lookup', title: 'Names and ids', description: 'Customers, projects, people and open tasks with their ids — for api calls. Optional `text` narrows every list to names containing it.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, annotations: RO },
        ...TOOLS.map(t => ({ name: t.name, description: t.description + (t.write ? ' (מתבצע מיד)' : ''), inputSchema: t.input_schema, annotations: t.write ? WRITE : RO })),
        {
            name: 'api', title: 'Any action in the tool',
            description: 'Call the tool\'s own API as this person: anything the screens can do (customers, projects, milestones, tasks, hours, approvals, people, permissions, sales, quotes). The guide lists every path and body. Ask the person before removing anything.',
            inputSchema: {
                type: 'object', required: ['method', 'path'],
                properties: {
                    method: { type: 'string', enum: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] },
                    path: { type: 'string', description: 'e.g. "/customers", "/tasks?view=late", "/projects/p_123"' },
                    body: { type: 'object', description: 'The JSON body for POST / PATCH / PUT.' },
                },
            },
            annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
        },
    ];
}

async function lookup(u, { text } = {}) {
    const snap = await snapshot();
    const sc = scopeFor(u, snap);
    const has = (s) => !text || String(s ?? '').includes(text);
    const userOf = new Map((await db.select({ id: users.id, employeeId: users.employeeId }).from(users)).map(x => [x.employeeId, x.id]));
    return {
        customers: sc.customers().filter(c => has(c.name)).map(c => ({ id: c.id, name: c.name, status: c.status })),
        projects: sc.projects().filter(p => has(`${p.name} ${snap.byId.cust.get(p.customerId)?.name}`)).map(p => ({ id: p.id, name: p.name, customer: snap.byId.cust.get(p.customerId)?.name, status: p.status })),
        people: sc.employees().filter(e => has(e.name)).map(e => ({ employeeId: e.id, userId: userOf.get(e.id), name: e.name, title: e.title, active: e.active })),
        open_tasks: sc.tasks().filter(m.isOpen).filter(t => has(`${t.num} ${t.title}`)).slice(0, 200).map(t => ({ id: t.id, num: t.num, title: t.title, status: t.status })),
    };
}

/** The tool's own REST API, called as this user on this same server — the API keeps every check. */
async function callApi(u, { method, path, body }) {
    if (typeof path !== 'string' || !path.startsWith('/') || path.includes('..') || path.startsWith('//') || /^\/(mcp|auth)\b/.test(path))
        throw Object.assign(new Error('path must be a tool path from the guide, e.g. "/customers"'), { status: 400 });
    const port = process.env.PORT || 3000;
    const r = await fetch(`http://127.0.0.1:${port}/api/management-2${path}`, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${signSession(u.userId)}` },
        body: ['GET', 'DELETE'].includes(method) || body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.text();
    if (!r.ok) {
        // A validation error names each bad field, so the model can fix its request.
        const fields = Array.isArray(data?.details) ? ` — ${data.details.map(i => `${(i.path || []).join('.') || 'body'}: ${i.message}`).join('; ')}` : '';
        throw Object.assign(new Error(`${(data && data.error) || `${r.status} ${r.statusText}`}${fields}`), { status: r.status });
    }
    return data;
}

async function runTool(u, name, input = {}) {
    if (name === 'guide')
        return guide(u);
    if (name === 'lookup')
        return lookup(u, input);
    if (name === 'api')
        return callApi(u, input);
    const tool = TOOLS.find(t => t.name === name);
    if (!tool)
        throw Object.assign(new Error(`no tool called ${name}`), { status: 400 });
    const snap = await snapshot();
    const c = { u, snap, sc: scopeFor(u, snap) };
    if (!tool.write)
        return tool.run(c, input);
    const { _display, ...payload } = tool.preview(c, input);
    const result = await tool.run(c, payload);
    return { done: _display, result };
}

function buildServer(u) {
    const server = new Server(
        { name: NAME, title: 'Aspect — ניהול', version: '1.0.0' },
        { capabilities: { tools: {} }, instructions: guide(u) },
    );
    const asText = (v) => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolList() }));
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
        try {
            return asText(await runTool(u, req.params.name, req.params.arguments || {}));
        }
        catch (err) {
            // Errors go back as results: the model reads the sentence and acts on it.
            const status = err.status || (err.name === 'ZodError' ? 400 : 500);
            if (status >= 500 && err.name !== 'Forbidden' && !/^לא נמצא/.test(err.message))
                console.error(`[management-2] mcp ${req.params.name}:`, err);
            const message = err.name === 'ZodError' ? `invalid input: ${JSON.stringify(err.issues?.map(i => `${i.path.join('.')}: ${i.message}`))}` : err.message;
            return { isError: true, ...asText({ error: message }) };
        }
    });
    return server;
}

/* ---------- routes ---------- */

/** The signed-in person's own link and ready-to-paste prompts (the "AI שלי" screen). */
router.get('/mcp-link', requireAuth, (req, res) => {
    if (!can(req.user, 'ai'))
        return res.status(403).json({ error: 'אין הרשאה: שימוש בעוזר AI' });
    res.json(prompts(linkFor(req, req.user.userId)));
});

router.all('/mcp', (req, res) => sendText(res, 'This link is missing its personal key. Copy the full link from the tool: "ה-AI שלי".', 401));

router.use('/mcp/:key', async (req, res, next) => {
    try {
        const userId = verifyMcpKey(req.params.key);
        const u = userId ? await loadUser(userId) : null;
        if (!u)
            return sendText(res, 'This link is not valid (or its person was switched off). Copy a fresh one from the tool: "ה-AI שלי".', 401);
        if (!can(u, 'ai'))
            return sendText(res, 'This person is not allowed to use AI in the tool. Ask the tool\'s admin.', 403);
        req.mcpUser = u;
        next();
    }
    catch (err) {
        next(err);
    }
});

router.get('/mcp/:key', (req, res) => {
    // An MCP client asking for an event stream: this server is stateless and never pushes.
    const accept = String(req.headers.accept || '');
    if (accept.includes('text/event-stream') && !/text\/(plain|html)|\*\/\*/.test(accept))
        return res.status(405).set('Allow', 'GET, POST').end();
    sendText(res, guide(req.mcpUser, { forFetch: true }));
});

router.post('/mcp/:key', async (req, res) => {
    const server = buildServer(req.mcpUser);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close().catch(() => { }); server.close().catch(() => { }); });
    try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
    }
    catch (err) {
        console.error('[management-2] mcp transport:', err);
        if (!res.headersSent)
            res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
});

router.delete('/mcp/:key', (_req, res) => res.status(405).set('Allow', 'GET, POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: this MCP server is stateless.' }, id: null }));

module.exports = { mcp: router };

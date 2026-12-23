/**
 * Aspect AI Assistant – tool-using agent loop.
 * The model sees only what the user may see (tools are scoped), every query is audited,
 * and write actions return as pending actions for explicit user confirmation.
 */
const { getProvider } = require('./provider');
const { toolSpecs, callTool } = require('./tools');
const { config } = require('../config');
const { audit } = require('../audit');
const { today } = require('../services/metrics');
const ROLE_HE = { ceo: 'מנכ״ל', admin: 'מנהל מערכת', dept: 'מנהל מחלקה', pm: 'מנהל פרויקט', emp: 'עובד', finance: 'כספים', sales: 'מכירות' };
const systemPrompt = (u) => `אתה Aspect AI Assistant – עוזר ניהולי פנים-ארגוני של Aspect Information Systems (BI ו-AI לקמעונאות).
היום: ${today()}. המשתמש: ${u.name}, הרשאה: ${ROLE_HE[u.role] ?? u.role}.
כללים:
- ענה רק על בסיס נתונים שהתקבלו מהכלים. אל תמציא מספרים. אם חסר מידע או שאין הרשאה – אמור זאת.
- שלוף נתונים בכלים לפני שאתה עונה; מותר לקרוא לכמה כלים.
- אם כלי החזיר שגיאת הרשאה – הסבר שאין גישה ואל תנסה לעקוף.
- פעולות שמשנות מידע: השתמש בכלי הכתיבה. הן לא מבוצעות מיד – המשתמש יאשר אותן בממשק. אמור לו שהפעולה ממתינה לאישורו.
- המר תאריכים יחסיים ("יום חמישי") לתאריך YYYY-MM-DD עתידי.
- עברית תמציתית ופשוטה. מסקנה קודם, אחר כך פירוט. טבלאות markdown קצרות כשמתאים. סכומים ב-₪.
- בסוף תשובה עם תובנות הוסף שורה: "מבוסס על: <מקורות> · עדכני ל-${today()}".`;
/**
 * The tool loop. `onEvent` (optional) gets the answer live: {type:'text', delta}, {type:'clear'} (a step ended in tool
 * calls, so the text so far was only a preface), {type:'tool', name}, {type:'pending', action}. `signal` stops it.
 * Every tool call is written to the audit log ("שאילתת AI"), also when the run is stopped half-way.
 */
async function chat(u, history, { onEvent, signal } = {}) {
    const provider = getProvider();
    const messages = history.slice(-16).map(m => ({ role: m.role, content: m.content }));
    const toolsUsed = [], pendingActions = [], usage = { input: 0, output: 0 }, toolLog = [];
    const emit = (ev) => { if (onEvent && !signal?.aborted)
        onEvent(ev); };
    const stopped = () => Object.assign(new Error('הבקשה בוטלה'), { name: 'AbortError', status: 499 });
    try {
        for (let step = 0; step < config.ai.maxSteps; step++) {
            if (signal?.aborted)
                throw stopped();
            const req = { system: systemPrompt(u), messages, tools: toolSpecs(), userId: u.email };
            const r = onEvent && provider.stream
                ? await provider.stream({ ...req, signal, onText: (delta) => emit({ type: 'text', delta }) })
                : await provider.complete(req);
            if (signal?.aborted)
                throw stopped();
            usage.input += r.usage?.input ?? 0;
            usage.output += r.usage?.output ?? 0;
            messages.push({ role: 'assistant', content: r.content });
            const calls = r.content.filter((b) => b.type === 'tool_use');
            if (r.stopReason !== 'tool_use' || !calls.length) {
                const reply = r.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
                if (onEvent && !provider.stream)
                    emit({ type: 'text', delta: reply });
                await audit(u, 'ai_query', 'ai', null, `${history.at(-1)?.content.slice(0, 200)} | כלים: ${toolsUsed.join(',')}`, { viaAi: true });
                return { reply, toolsUsed, pendingActions, usage };
            }
            emit({ type: 'clear' });
            const results = [];
            for (const call of calls) {
                toolsUsed.push(call.name);
                toolLog.push(call);
                emit({ type: 'tool', name: call.name });
                try {
                    const out = await callTool(u, call.name, call.input);
                    if (out.pending) {
                        pendingActions.push(out.pending);
                        emit({ type: 'pending', action: out.pending });
                    }
                    results.push({ type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(out.result).slice(0, 60000) });
                }
                catch (e) {
                    results.push({ type: 'tool_result', tool_use_id: call.id, content: `שגיאה: ${e.message}`, is_error: true });
                }
            }
            messages.push({ role: 'user', content: results });
        }
        return { reply: 'לא הצלחתי להשלים את הבקשה במספר הצעדים המותר. נסה לנסח שאלה ממוקדת יותר.', toolsUsed, pendingActions, usage };
    }
    finally {
        // One audit row per tool call, written at the end so the per-request data snapshot is not reloaded between tools.
        for (const call of toolLog)
            await audit(u, 'ai_tool', 'ai', null, `${call.name} ${JSON.stringify(call.input ?? {}).slice(0, 300)}`, { viaAi: true, after: { tool: call.name, input: call.input ?? {} } }).catch(() => { });
    }
}

module.exports = { systemPrompt, chat };

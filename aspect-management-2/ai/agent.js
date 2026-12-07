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
async function chat(u, history) {
    const provider = getProvider();
    const messages = history.slice(-16).map(m => ({ role: m.role, content: m.content }));
    const toolsUsed = [], pendingActions = [], usage = { input: 0, output: 0 };
    for (let step = 0; step < config.ai.maxSteps; step++) {
        const r = await provider.complete({ system: systemPrompt(u), messages, tools: toolSpecs(), userId: u.email });
        usage.input += r.usage?.input ?? 0;
        usage.output += r.usage?.output ?? 0;
        messages.push({ role: 'assistant', content: r.content });
        const calls = r.content.filter((b) => b.type === 'tool_use');
        if (r.stopReason !== 'tool_use' || !calls.length) {
            const reply = r.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
            await audit(u, 'ai_query', 'ai', null, `${history.at(-1)?.content.slice(0, 200)} | כלים: ${toolsUsed.join(',')}`, { viaAi: true });
            return { reply, toolsUsed, pendingActions, usage };
        }
        const results = [];
        for (const call of calls) {
            toolsUsed.push(call.name);
            try {
                const out = await callTool(u, call.name, call.input);
                if (out.pending)
                    pendingActions.push(out.pending);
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

module.exports = { systemPrompt, chat };

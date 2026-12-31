const nodemailer = require('nodemailer');

const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.GMAIL_USER,
    pass: process.env.GMAIL_APP_PASSWORD,
  },
});

// Task links open the board of the environment that sent the email.
const APP_URL = String(process.env.LYBI_APP_URL || 'https://lybi.ai').replace(/\/+$/, '');

async function sendLybiContactEmail({ name, email, company, message }) {
  const recipients = 'noa@lybi.ai, hila@lybi.ai';

  const text = [
    `New contact form submission from Lybi landing page`,
    ``,
    `Name:    ${name}`,
    `Email:   ${email}`,
    `Company: ${company || '—'}`,
    `Message: ${message || '—'}`,
  ].join('\n');

  await transporter.sendMail({
    from: `"Lybi Contact" <${process.env.GMAIL_USER}>`,
    to: recipients,
    replyTo: email,
    subject: `New contact: ${name}`,
    text,
  });
}

async function sendAspectContactEmail({ name, email, company, message }) {
  const recipients = 'shlomi@boostart.io';

  const text = [
    `New contact form submission from Aspect landing page`,
    ``,
    `Name:    ${name}`,
    `Email:   ${email}`,
    `Company: ${company || '—'}`,
    `Message: ${message || '—'}`,
  ].join('\n');

  await transporter.sendMail({
    from: `"Aspect Contact" <${process.env.GMAIL_USER}>`,
    to: recipients,
    subject: `New Aspect contact: ${name}`,
    text,
  });
}

// Friendly labels for notification types
const NOTIFICATION_TYPE_LABELS = {
  mention: 'You were mentioned',
  comment_on_assigned: 'New comment on your task',
  assigned: 'Task assigned to you',
  deployed: 'Task deployed',
};

function notificationTypeLabel(type) {
  if (NOTIFICATION_TYPE_LABELS[type]) return NOTIFICATION_TYPE_LABELS[type];
  if (type && type.startsWith('assigned_by:')) return `Assigned by ${type.slice(12)}`;
  if (type && type.startsWith('moved_to_')) return `Task moved to ${type.slice(9).replace(/_/g, ' ')}`;
  return type;
}

function stripHtml(html) {
  if (!html) return '';
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Send a batched task-board attention email to a recipient.
 * @param {object} params
 * @param {string} params.recipientEmail
 * @param {string} params.recipientName
 * @param {Array}  params.notifications - rows from DB join (task_id, task_title, type, comment_author, comment_content, created_at)
 */
function deriveBoardName(notifications) {
  const domains = new Set(notifications.map(n => n.task_domain).filter(Boolean));
  if (domains.size === 1) {
    const d = [...domains][0];
    return `${d.charAt(0).toUpperCase() + d.slice(1)} Board`;
  }
  return 'Task Board';
}

async function sendTaskAttentionEmail({ recipientEmail, recipientName, notifications, needsAttention = [] }) {
  const count = notifications.length;
  const boardName = deriveBoardName(notifications);
  const subject = count === 1
    ? `${boardName} - 1 item needs your attention`
    : `${boardName} - ${count} items need your attention`;

  // Group by task to avoid repeating task title
  const byTask = {};
  for (const n of notifications) {
    if (!byTask[n.task_id]) {
      byTask[n.task_id] = { id: n.task_id, title: n.task_title, status: n.task_status, events: [] };
    }
    byTask[n.task_id].events.push(n);
  }

  const taskRows = Object.values(byTask).map(task => {
    const eventLines = task.events.map(e => {
      const label = notificationTypeLabel(e.type);
      const snippet = e.comment_content ? ` — "${stripHtml(e.comment_content).slice(0, 120)}"` : '';
      const by = e.comment_author ? ` by ${e.comment_author}` : '';
      return `<li style="margin:4px 0;color:#374151;">${label}${by}${snippet}</li>`;
    }).join('');

    const statusBadge = {
      todo: '#6B7280',
      in_progress: '#2563EB',
      done: '#16A34A',
    }[task.status] || '#6B7280';

    return `
      <tr>
        <td style="padding:16px;border-bottom:1px solid #E5E7EB;vertical-align:top;">
          <div style="font-weight:600;font-size:15px;margin-bottom:6px;">
            <a href="${APP_URL}/tasks/${task.id}" style="color:#2563EB;text-decoration:none;font-weight:600;">${task.title}</a>
            <span style="display:inline-block;margin-left:8px;padding:2px 8px;border-radius:999px;background:${statusBadge};color:#fff;font-size:11px;font-weight:500;vertical-align:middle;">${task.status.replace('_', ' ')}</span>
          </div>
          <ul style="margin:0;padding-left:18px;">${eventLines}</ul>
        </td>
      </tr>`;
  }).join('');

  const html = `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#F9FAFB;font-family:Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#F9FAFB;padding:32px 0;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;box-shadow:0 1px 4px rgba(0,0,0,0.08);overflow:hidden;">

        <!-- Header -->
        <tr>
          <td style="background:#2563EB;padding:24px 32px;">
            <span style="color:#fff;font-size:20px;font-weight:700;">${boardName}</span>
            <span style="color:#BFDBFE;font-size:14px;margin-left:12px;">Attention needed</span>
          </td>
        </tr>

        <!-- Intro -->
        <tr>
          <td style="padding:24px 32px 8px;">
            <p style="margin:0;color:#374151;font-size:15px;">
              Hi ${recipientName}, you have <strong>${count} item${count > 1 ? 's' : ''}</strong> that need${count === 1 ? 's' : ''} your attention:
            </p>
          </td>
        </tr>

        <!-- Task list -->
        <tr>
          <td style="padding:8px 32px 24px;">
            <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #E5E7EB;border-radius:6px;overflow:hidden;">
              ${taskRows}
            </table>
          </td>
        </tr>

        ${needsAttention.length > 0 ? `
        <!-- Needs my attention section -->
        <tr>
          <td style="padding:8px 32px 4px;">
            <h2 style="margin:0 0 6px;color:#111827;font-size:15px;font-weight:600;">
              Open items still needing your attention
            </h2>
            <p style="margin:0 0 10px;color:#6B7280;font-size:12px;">
              Tasks where someone replied or @mentioned you and you haven't responded yet.
            </p>
          </td>
        </tr>
        <tr>
          <td style="padding:0 32px 24px;">
            <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #E5E7EB;border-radius:6px;overflow:hidden;">
              ${needsAttention.map(t => {
                const badge = ({ todo: '#6B7280', in_progress: '#2563EB', done: '#16A34A' })[t.task_status] || '#6B7280';
                return `
                  <tr>
                    <td style="padding:12px 16px;border-bottom:1px solid #E5E7EB;">
                      <a href="${APP_URL}/tasks/${t.task_id}" style="color:#2563EB;text-decoration:none;font-weight:600;font-size:14px;">${t.task_title}</a>
                      <span style="display:inline-block;margin-left:8px;padding:2px 8px;border-radius:999px;background:${badge};color:#fff;font-size:11px;font-weight:500;vertical-align:middle;">${t.task_status.replace('_', ' ')}</span>
                    </td>
                  </tr>`;
              }).join('')}
            </table>
          </td>
        </tr>
        ` : ''}

        <!-- Footer -->
        <tr>
          <td style="padding:16px 32px;border-top:1px solid #E5E7EB;background:#F9FAFB;">
            <p style="margin:0;color:#9CA3AF;font-size:12px;">
              This is an automated notification from your task board.
            </p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;

  await transporter.sendMail({
    from: `"${boardName}" <${process.env.GMAIL_USER}>`,
    to: recipientEmail,
    subject,
    html,
  });
}

async function sendAgentErrorEmail({ agentName, contactEmails, errorMessage, conversationId }) {
  const recipients = contactEmails.filter(Boolean).join(', ');
  if (!recipients) return;

  const subject = `Agent error: ${agentName}`;
  const time = new Date().toUTCString();

  const html = `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#F9FAFB;font-family:Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#F9FAFB;padding:32px 0;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;box-shadow:0 1px 4px rgba(0,0,0,0.08);overflow:hidden;">

        <tr>
          <td style="background:#2563EB;padding:24px 32px;">
            <span style="color:#fff;font-size:20px;font-weight:700;">${agentName}</span>
            <span style="color:#BFDBFE;font-size:14px;margin-left:12px;">Error alert</span>
          </td>
        </tr>

        <tr>
          <td style="padding:24px 32px 8px;">
            <p style="margin:0;color:#374151;font-size:15px;">A chat error occurred and the user received an error message.</p>
          </td>
        </tr>

        <tr>
          <td style="padding:8px 32px 24px;">
            <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #E5E7EB;border-radius:6px;overflow:hidden;">
              <tr>
                <td style="padding:16px;border-bottom:1px solid #E5E7EB;vertical-align:top;">
                  <div style="font-size:11px;font-weight:600;color:#9CA3AF;text-transform:uppercase;letter-spacing:0.5px;margin-bottom:6px;">Error</div>
                  <div style="font-size:13px;color:#B91C1C;font-family:monospace;word-break:break-all;">${errorMessage || 'Unknown error'}</div>
                </td>
              </tr>
              <tr>
                <td style="padding:12px 16px;border-bottom:1px solid #E5E7EB;">
                  <div style="font-size:11px;font-weight:600;color:#9CA3AF;text-transform:uppercase;letter-spacing:0.5px;margin-bottom:4px;">Conversation ID</div>
                  <div style="font-size:13px;color:#374151;font-family:monospace;">${conversationId || '—'}</div>
                </td>
              </tr>
              <tr>
                <td style="padding:12px 16px;">
                  <div style="font-size:11px;font-weight:600;color:#9CA3AF;text-transform:uppercase;letter-spacing:0.5px;margin-bottom:4px;">Time</div>
                  <div style="font-size:13px;color:#374151;">${time}</div>
                </td>
              </tr>
            </table>
          </td>
        </tr>

        <tr>
          <td style="padding:16px 32px;border-top:1px solid #E5E7EB;background:#F9FAFB;">
            <p style="margin:0;color:#9CA3AF;font-size:12px;">Automated alert from your agent platform. Configure recipients in the agent admin dashboard.</p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;

  await transporter.sendMail({
    from: `"${agentName} Alerts" <${process.env.GMAIL_USER}>`,
    to: recipients,
    subject,
    html,
    text: `An error occurred in the ${agentName} agent chat.\n\nError: ${errorMessage || 'Unknown error'}\nConversation: ${conversationId || '—'}\nTime: ${time}`,
  });
}

/**
 * Every feedback item, whatever it is about, goes to Aspect's inbox (task
 * #139) — customers use the feedback button too, not only us. No attempt to
 * pick out the data-related ones: that would need an LLM to classify each.
 *
 * `bodyHtml` is the already-sanitised feedback HTML (general feedback) or
 * escaped plain text. Pasted screenshots arrive as data: URIs, which Gmail
 * strips — they are moved into inline cid attachments instead.
 */
async function sendFeedbackEmail({ agentName, source, bodyHtml, tags, contact, contextUrl, user, question, answer }) {
  const recipients = 'info@aspect-tech.com';

  const attachments = [];
  const html = String(bodyHtml || '').replace(/src="data:(image\/[a-z+.-]+);base64,([^"]+)"/gi, (m, type, data) => {
    const cid = `fb-img-${attachments.length + 1}@aspect`;
    attachments.push({ filename: `screenshot-${attachments.length + 1}.${type.split('/')[1].replace('jpeg', 'jpg').replace(/\+.*/, '')}`, content: Buffer.from(data, 'base64'), contentType: type, cid });
    return `src="cid:${cid}"`;
  });

  const row = (label, value) => value ? `
              <tr><td style="padding:10px 16px;border-bottom:1px solid #E5E7EB;">
                <div style="font-size:11px;font-weight:600;color:#9CA3AF;text-transform:uppercase;letter-spacing:0.5px;margin-bottom:4px;">${label}</div>
                <div style="font-size:13px;color:#374151;white-space:pre-wrap;word-break:break-word;">${value}</div>
              </td></tr>` : '';
  const tagNames = (tags || []).map(t => t?.name || t).filter(Boolean).join(', ');
  const plain = stripHtml(html).replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  const who = user ? [user.name, user.email].filter(Boolean).join(' · ') : '';

  const page = `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#F9FAFB;font-family:Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#F9FAFB;padding:32px 0;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;box-shadow:0 1px 4px rgba(0,0,0,0.08);overflow:hidden;">
        <tr>
          <td style="background:#2563EB;padding:24px 32px;">
            <span style="color:#fff;font-size:20px;font-weight:700;">${escapeHtml(agentName)}</span>
            <span style="color:#BFDBFE;font-size:14px;margin-left:12px;">New feedback</span>
          </td>
        </tr>
        <tr>
          <td style="padding:24px 32px 8px;">
            <div dir="auto" style="font-size:15px;color:#111827;line-height:1.55;word-break:break-word;">${html}</div>
          </td>
        </tr>
        <tr>
          <td style="padding:8px 32px 24px;">
            <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #E5E7EB;border-radius:6px;overflow:hidden;">
              ${row('Type', source === 'general' ? 'General feedback (feedback button)' : 'Feedback on a chat answer')}
              ${row('From', escapeHtml(who))}
              ${row('Contact', escapeHtml(contact))}
              ${row('Page', contextUrl ? `<a href="${escapeHtml(contextUrl)}" style="color:#2563EB;">${escapeHtml(contextUrl)}</a>` : '')}
              ${row('Question', escapeHtml(question))}
              ${row('Answer', escapeHtml(answer))}
              ${row('Tags', escapeHtml(tagNames))}
              ${row('Time', new Date().toUTCString())}
            </table>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  await transporter.sendMail({
    from: `"${String(agentName).replace(/"/g, '')} Feedback" <${process.env.GMAIL_USER}>`,
    to: recipients,
    replyTo: contact && /@/.test(contact) ? contact : (user?.email || undefined),
    subject: `Feedback: ${agentName} - ${plain.slice(0, 80) || 'screenshot'}`,
    html: page,
    text: [
      `New feedback - ${agentName}`, '',
      plain,
      '',
      who && `From: ${who}`,
      contact && `Contact: ${contact}`,
      contextUrl && `Page: ${contextUrl}`,
      question && `Question: ${question}`,
      answer && `Answer: ${answer}`,
      tagNames && `Tags: ${tagNames}`,
    ].filter(x => x !== false && x !== null && x !== undefined).join('\n'),
    attachments,
  });
}

/**
 * Send a "What's New" digest email listing every deployed task that the
 * recipient hasn't dismissed yet. Mirrors the in-app What's New list.
 *
 * @param {object} params
 * @param {string} params.recipientEmail
 * @param {string} params.recipientName
 * @param {Array}  params.tasks - { task_id, task_title, task_status, task_domain, deployed_at }
 */
async function sendDeployedDigestEmail({ recipientEmail, recipientName, tasks }) {
  const count = tasks.length;
  const subject = count === 1
    ? `Task Board - 1 newly deployed task`
    : `Task Board - ${count} newly deployed tasks`;

  const rows = tasks.map(t => {
    const badge = ({ todo: '#6B7280', in_progress: '#2563EB', done: '#16A34A' })[t.task_status] || '#6B7280';
    const deployedDate = t.deployed_at ? new Date(t.deployed_at).toISOString().slice(0, 10) : '';
    return `
      <tr>
        <td style="padding:14px 16px;border-bottom:1px solid #E5E7EB;">
          <a href="${APP_URL}/tasks/${t.task_id}" style="color:#2563EB;text-decoration:none;font-weight:600;font-size:14px;">${t.task_title}</a>
          <span style="display:inline-block;margin-left:8px;padding:2px 8px;border-radius:999px;background:${badge};color:#fff;font-size:11px;font-weight:500;vertical-align:middle;">${t.task_status.replace('_', ' ')}</span>
          <div style="margin-top:4px;color:#9CA3AF;font-size:11px;">Deployed ${deployedDate}</div>
        </td>
      </tr>`;
  }).join('');

  const html = `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#F9FAFB;font-family:Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#F9FAFB;padding:32px 0;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;box-shadow:0 1px 4px rgba(0,0,0,0.08);overflow:hidden;">

        <tr>
          <td style="background:#16A34A;padding:24px 32px;">
            <span style="color:#fff;font-size:20px;font-weight:700;">What's New</span>
            <span style="color:#DCFCE7;font-size:14px;margin-left:12px;">Recently deployed</span>
          </td>
        </tr>

        <tr>
          <td style="padding:24px 32px 8px;">
            <p style="margin:0;color:#374151;font-size:15px;">
              Hi ${recipientName}, ${count === 1 ? 'a task was' : `${count} tasks were`} deployed and you haven't reviewed ${count === 1 ? 'it' : 'them'} yet.
            </p>
          </td>
        </tr>

        <tr>
          <td style="padding:8px 32px 24px;">
            <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #E5E7EB;border-radius:6px;overflow:hidden;">
              ${rows}
            </table>
          </td>
        </tr>

        <tr>
          <td style="padding:16px 32px;border-top:1px solid #E5E7EB;background:#F9FAFB;">
            <p style="margin:0;color:#9CA3AF;font-size:12px;">
              Open each task to dismiss it from your What's New list. This digest is sent every 3 hours while items remain.
            </p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;

  await transporter.sendMail({
    from: `"Task Board" <${process.env.GMAIL_USER}>`,
    to: recipientEmail,
    subject,
    html,
  });
}

const escapeHtml = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * Error center alert (task #903): a serious kind of error appeared for the
 * first time, or came back after being marked handled.
 *
 * @param {object} a
 * @param {string} a.to
 * @param {string} a.agentSlug     null = not tied to one agent
 * @param {string} a.what          'new' | 'back'
 * @param {object} a.error         { area, kind, code, message, source, conversationId }
 * @param {string} a.link          Admin → Errors of the agent
 */
async function sendErrorCenterAlert({ to, agentSlug, what, error, link }) {
  const where = agentSlug || 'the server';
  const subject = `${what === 'back' ? 'Error is back' : 'New error'} · ${where} · ${String(error.message || '').slice(0, 70)}`;
  const rows = [
    ['What', what === 'back' ? 'Marked handled, and it happened again' : 'Happened for the first time'],
    ['Where', `${error.area}${error.code ? ' · ' + error.code : ''}`],
    ['Kind', error.kind],
    ...(error.severity ? [['Severity', error.severity]] : []),
    ['Conversation', error.conversationId ? `#${error.conversationId}${error.source ? ' (' + error.source + ')' : ''}` : '—'],
    ['Time', new Date().toUTCString()],
  ];
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
<body style="margin:0;padding:24px;background:#F9FAFB;font-family:Arial,sans-serif;">
  <table width="600" cellpadding="0" cellspacing="0" style="margin:0 auto;background:#fff;border-radius:8px;border:1px solid #E5E7EB;">
    <tr><td style="padding:20px 24px;border-bottom:1px solid #E5E7EB;">
      <div style="font-size:12px;font-weight:700;color:#B91C1C;text-transform:uppercase;letter-spacing:0.5px;">${what === 'back' ? 'Error is back' : 'New error'} · ${escapeHtml(where)}</div>
      <div style="margin-top:8px;font-size:14px;color:#111827;font-family:monospace;word-break:break-word;">${escapeHtml(error.message)}</div>
    </td></tr>
    ${rows.map(([k, v]) => `<tr><td style="padding:8px 24px;font-size:13px;color:#374151;"><span style="display:inline-block;width:110px;color:#9CA3AF;">${k}</span>${escapeHtml(v)}</td></tr>`).join('')}
    ${link ? `<tr><td style="padding:16px 24px 20px;"><a href="${escapeHtml(link)}" style="color:#4F46E5;font-weight:700;font-size:13px;">Open Admin → Errors</a></td></tr>` : ''}
  </table>
</body></html>`;
  await transporter.sendMail({
    from: `"Lybi Errors" <${process.env.GMAIL_USER}>`,
    to,
    subject,
    html,
    text: [
      `${what === 'back' ? 'Error is back' : 'New error'} — ${where}`, '', String(error.message || ''), '',
      ...rows.map(([k, v]) => `${k}: ${v}`),
      ...(link ? ['', link] : []),
    ].join('\n'),
  });
}

/**
 * Blocker alert: a LYBI board task was opened as, or changed to, priority
 * "blocker" — sent the moment it happens, never batched into the digest.
 *
 * @param {object} a
 * @param {string} a.to
 * @param {object} a.task       the saved task row
 * @param {string} a.by         who opened / raised it
 * @param {string} a.what       'created' | 'raised'
 */
async function sendBlockerAlertEmail({ to, task, by, what }) {
  const who = by || 'Someone';
  const link = `${APP_URL}/tasks/${task.id}`;
  const subject = `🚨 BLOCKER – handle now: #${task.id} ${String(task.title || '').slice(0, 120)} (${what === 'raised' ? 'raised' : 'opened'} by ${who})`;
  const when = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Jerusalem', dateStyle: 'medium', timeStyle: 'short' });
  // Board descriptions are HTML: keep line breaks, drop tags, decode the
  // common entities — the result is escaped again when it goes into the mail.
  const description = String(task.description || '')
    .replace(/<\s*(br|\/p|\/div|\/li|\/h\d)\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim() || '—';
  const rows = [
    [what === 'raised' ? 'Raised to Blocker by' : 'Opened by', who],
    ['When', `${when} (Israel time)`],
    ['Type', task.type || '—'],
    ['Assignee', task.assignee || '—'],
    ['Status', String(task.status || 'todo').replace(/_/g, ' ')],
  ];
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
<body style="margin:0;padding:24px;background:#F9FAFB;font-family:Arial,sans-serif;">
  <table width="600" cellpadding="0" cellspacing="0" style="margin:0 auto;background:#fff;border-radius:8px;border:2px solid #991B1B;overflow:hidden;">
    <tr><td style="padding:22px 24px;background:#991B1B;color:#fff;text-align:center;">
      <div style="font-size:24px;font-weight:800;letter-spacing:0.5px;">🚨 BLOCKER – needs to be handled right now</div>
      <div dir="rtl" style="margin-top:6px;font-size:18px;font-weight:700;">חוסם – צריך טיפול מיידי</div>
    </td></tr>
    <tr><td style="padding:20px 24px 8px;">
      <div style="font-size:13px;color:#991B1B;font-weight:700;">Task #${task.id}</div>
      <div style="margin-top:4px;font-size:20px;font-weight:700;color:#111827;word-break:break-word;">${escapeHtml(task.title)}</div>
    </td></tr>
    ${rows.map(([k, v]) => `<tr><td style="padding:6px 24px;font-size:14px;color:#374151;"><span style="display:inline-block;width:170px;color:#6B7280;">${escapeHtml(k)}</span><strong>${escapeHtml(v)}</strong></td></tr>`).join('')}
    <tr><td style="padding:14px 24px 4px;">
      <div style="font-size:12px;color:#6B7280;text-transform:uppercase;letter-spacing:0.5px;margin-bottom:6px;">Description</div>
      <div style="font-size:14px;color:#111827;line-height:1.5;white-space:pre-wrap;word-break:break-word;background:#FEF2F2;border-radius:6px;padding:12px;">${escapeHtml(description.slice(0, 2000))}</div>
    </td></tr>
    <tr><td style="padding:22px 24px 26px;text-align:center;">
      <a href="${escapeHtml(link)}" style="display:inline-block;background:#B91C1C;color:#fff;text-decoration:none;font-weight:800;font-size:17px;padding:14px 32px;border-radius:8px;">Open task #${task.id} now →</a>
    </td></tr>
  </table>
</body></html>`;
  await transporter.sendMail({
    from: `"Lybi Board – BLOCKER" <${process.env.GMAIL_USER}>`,
    to,
    subject,
    html,
    text: [
      'BLOCKER – needs to be handled right now',
      'חוסם – צריך טיפול מיידי',
      '',
      `#${task.id} ${task.title}`,
      ...rows.map(([k, v]) => `${k}: ${v}`),
      '',
      description.slice(0, 2000),
      '',
      link,
    ].join('\n'),
    headers: { 'X-Priority': '1', Importance: 'high' },
  });
}

/**
 * A note a visitor wrote on a voice page (voiceChannel POST /note), emailed as written.
 * @param {object} a
 * @param {string[]} a.to       the page's notify.to (VOICE_PAGES)
 * @param {string}   a.subject  the page's notify.subject
 * @param {string}   a.page     the page's name
 * @param {string}   a.text     what the visitor wrote
 * @param {string}   a.visitor  the page's visitor id (one browser)
 */
async function sendPageNoteEmail({ to, subject, page, text, visitor }) {
  const when = new Date().toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' });
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
<body style="margin:0;padding:24px;background:#F9FAFB;font-family:Arial,sans-serif;">
  <div dir="rtl" style="max-width:600px;margin:0 auto;background:#fff;border-radius:8px;border:1px solid #E5E7EB;padding:20px 24px;">
    <div style="font-size:16px;line-height:1.6;color:#111827;white-space:pre-wrap;word-break:break-word;">${escapeHtml(text)}</div>
    <div style="margin-top:16px;font-size:12px;color:#9CA3AF;" dir="ltr">${escapeHtml(when)} · page ${escapeHtml(page)} · visitor ${escapeHtml(visitor)}</div>
  </div>
</body></html>`;
  await transporter.sendMail({
    from: `"Lybi" <${process.env.GMAIL_USER}>`,
    to: to.join(', '),
    subject,
    html,
    text: [text, '', `${when} · page ${page} · visitor ${visitor}`].join('\n'),
  });
}

module.exports = { sendLybiContactEmail, sendPageNoteEmail, sendAspectContactEmail, sendTaskAttentionEmail, sendAgentErrorEmail, sendDeployedDigestEmail, sendErrorCenterAlert, sendBlockerAlertEmail, sendFeedbackEmail };

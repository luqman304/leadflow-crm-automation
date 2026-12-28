// Everything the system says, to customers and to staff.

function fill(template, values) {
  return template.replace(/\{(\w+)\}/g, (all, key) => (values[key] === undefined ? all : values[key]));
}

function firstName(name) {
  const first = String(name || '').trim().split(/\s+/)[0] || '';
  return /^[\p{L}'’.-]{2,40}$/u.test(first) ? first : '';
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/** Decides which replies to send. An empty plan is normal: spam, or already answered. */
function planReplies(lead, result, context, config) {
  const plan = { email: null, whatsapp: null, skipped: '' };
  if (result.category === 'spam') { plan.skipped = 'spam'; return plan; }
  if (lead.replied_at) { plan.skipped = 'already replied'; return plan; }
  if (context.recent_contact) { plan.skipped = 'same person was answered minutes ago'; return plan; }
  const texts = config.replies[result.language];
  const name = firstName(lead.name);
  const values = {
    greeting: name ? fill(texts.greeting, { name }) : texts.greeting_no_name,
    about: result.summary ? fill(texts.about, { summary: result.summary }) : texts.about_generic,
    next_step: fill(result.category === 'urgent' ? texts.next_step_urgent : texts.next_step, { business_phone: config.business.phone }),
    business: config.business.name, business_phone: config.business.phone,
  };
  if (lead.email) {
    const text = fill(texts.email_body, values);
    plan.email = {
      to: lead.email, subject: fill(texts.email_subject, values), text,
      html: text.split('\n\n').map((p) => '<p>' + escapeHtml(p).replace(/\n/g, '<br>') + '</p>').join('\n'),
    };
  }
  const to = String(lead.phone || '').replace(/\D/g, '');
  if (to && lead.source === 'whatsapp') {
    // The customer has just written to us, so the 24 hour service window is open and free text is allowed.
    plan.whatsapp = { messaging_product: 'whatsapp', to, type: 'text', text: { body: fill(texts.whatsapp_body, values) } };
  } else if (to && lead.whatsapp_opt_in && config.whatsapp.enabled) {
    // Nobody has opened a window here: approved template only, and only with opt in.
    plan.whatsapp = {
      messaging_product: 'whatsapp', to, type: 'template',
      template: {
        name: config.whatsapp.reply_template, language: { code: result.language },
        components: [{ type: 'body', parameters: [
          { type: 'text', text: name || texts.template_no_name },
          { type: 'text', text: (config.whatsapp.repeat_need && result.summary) || texts.template_generic_need },
        ] }],
      },
    };
  }
  if (!plan.email && !plan.whatsapp) { plan.skipped = 'no channel we may use'; plan.call_needed = true; }
  return plan;
}

/** Slack reads < > & as markup. Customer text must not be able to ping a channel or hide a link. */
function escapeSlack(text) {
  return String(text === undefined || text === null ? '' : text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function ownerByName(config, name) {
  return config.owners.find((o) => o.name === name);
}

function hotLeadAlert(lead, result, config, callNeeded) {
  const owner = ownerByName(config, lead.owner);
  const mention = owner && owner.slack_user_id ? `<@${owner.slack_user_id}>` : escapeSlack(lead.owner || 'unassigned');
  return {
    title: `${result.category === 'urgent' ? 'URGENT lead' : result.score >= config.alert_min_score ? 'High score lead' : 'New lead'}: ${result.score}/100${callNeeded ? ', please call' : ''}`,
    lines: [
      `*Need:* ${escapeSlack(result.summary || lead.message.slice(0, 200))}`,
      `*Why:* ${escapeSlack(result.reason)}`,
      `*From:* ${escapeSlack(lead.name || 'no name given')} | ${escapeSlack(lead.phone || 'no phone')} | ${escapeSlack(lead.email || 'no email')}`,
      `*Owner:* ${mention}`,
      ...(callNeeded ? ['No automatic reply was sent: there is no email and no permission for WhatsApp.'] : []),
    ],
    link: lead.crm_link || '',
  };
}

function errorAlert(what, error, lead, config) {
  return {
    title: `Problem: ${what}`,
    lines: [
      `*Error:* ${escapeSlack(error)}`,
      ...(lead ? [`*Lead:* ${escapeSlack(lead.name || 'no name')} | ${escapeSlack(lead.phone || lead.email)} | id ${lead.lead_id}`,
        `*Message:* ${escapeSlack(String(lead.message || '').slice(0, 500))}`] : []),
    ],
    link: config.sheet_url || '',
  };
}

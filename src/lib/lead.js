// Turns each intake format into one lead shape. Pure functions: no network, no n8n.

function cleanText(value, max) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);
}

function cleanEmail(value) {
  const email = cleanText(value, 254).toLowerCase();
  return /^[^\s@<>",;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/.test(email) ? email : '';
}

/** E.164, or an empty string when the number cannot be a real phone number. */
function cleanPhone(value, countryCode) {
  const raw = cleanText(value, 40);
  let digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  if (raw.startsWith('+')) digits = digits.replace(new RegExp('^' + countryCode + '0'), countryCode);
  else if (digits.startsWith('00')) digits = digits.slice(2);
  else if (digits.startsWith('0')) digits = countryCode + digits.slice(1);
  else if (!digits.startsWith(countryCode)) digits = countryCode + digits;
  return digits.length >= 8 && digits.length <= 15 ? '+' + digits : '';
}

function truthy(value) {
  if (Array.isArray(value)) return value.length > 0 && value.some(truthy);
  return value === true || /^(true|yes|on|1|oui)$/i.test(String(value || ''));
}

/** Tally sends a list of labelled fields. Question labels are matched through config.tally_labels. */
function fromTally(body, config) {
  const lead = {};
  for (const field of (body.data && body.data.fields) || []) {
    const label = String(field.label || '').toLowerCase();
    for (const [name, words] of Object.entries(config.tally_labels)) {
      if (lead[name] !== undefined || !words.some((w) => label.includes(w))) continue;
      let value = field.value;
      if (Array.isArray(value) && field.options) {
        value = value.map((id) => (field.options.find((o) => o.id === id) || {}).text).filter(Boolean).join(', ');
        if (name === 'whatsapp_opt_in') value = Boolean(value);
      }
      lead[name] = value;
      break;
    }
  }
  lead.submission_id = (body.data && (body.data.submissionId || body.data.responseId)) || body.eventId;
  return lead;
}

function normaliseForm(body, config, now) {
  const isTally = body && body.eventType === 'FORM_RESPONSE';
  const input = isTally ? fromTally(body, config) : body || {};
  const lead = {
    source: isTally ? 'tally_form' : 'web_form',
    message_id: cleanText(input.submission_id, 80),
    received_at: now,
    name: cleanText(input.name, 120),
    email: cleanEmail(input.email),
    phone: cleanPhone(input.phone, config.phone_country_code),
    message: cleanText(input.message, 4000),
    postcode: cleanText(input.postcode, 12),
    whatsapp_opt_in: truthy(input.whatsapp_opt_in),
    sample_data: truthy(input.sample_data),
  };
  // A field people never see. Only bots fill it in.
  const isBot = Boolean(cleanText(input.website, 200));
  const problems = [];
  if (!lead.message_id) problems.push('submission_id is missing');
  if (!lead.message) problems.push('message is empty');
  if (!lead.email && !lead.phone) problems.push('no usable email or phone');
  if (isBot) Object.assign(lead, { status: 'spam', category: 'spam', score: 1, reason: 'Hidden form field was filled in' });
  // An empty submission holds nothing to save. Anything with content is kept, even without contact details.
  return { lead, problems, is_bot: isBot, reject: !lead.message_id || (!lead.message && !lead.email && !lead.phone) };
}

function normaliseWhatsApp(body, config, now) {
  const leads = [];
  for (const entry of (body && body.entry) || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      for (const message of value.messages || []) {
        const contact = (value.contacts || []).find((c) => c.wa_id === message.from) || {};
        const text = (message.text && message.text.body) || (message.button && message.button.text) ||
          (message[message.type] && message[message.type].caption) || '[' + message.type + ' message]';
        leads.push({
          source: 'whatsapp',
          message_id: cleanText(message.id, 200),
          received_at: now,
          name: cleanText(contact.profile && contact.profile.name, 120),
          email: '',
          phone: cleanPhone('+' + message.from, config.phone_country_code),
          message: cleanText(text, 4000),
          postcode: '',
          whatsapp_opt_in: true,
          sample_data: Boolean(config.sample_data),
        });
      }
    }
  }
  return leads;
}

function uuidFromHash(hex) {
  const h = String(hex).toLowerCase();
  return [h.slice(0, 8), h.slice(8, 12), '5' + h.slice(13, 16),
    ((parseInt(h[16], 16) & 3) | 8).toString(16) + h.slice(17, 20), h.slice(20, 32)].join('-');
}

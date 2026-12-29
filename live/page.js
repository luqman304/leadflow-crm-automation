const EXAMPLES = [
  ['Leak, urgent', { name: 'Tom Baker', email: 'tom.baker@example.com', phone: '0611000001', whatsapp_opt_in: true, message: "Water is pouring through my bedroom ceiling after last night's storm. I need someone today please." }],
  ['Quote, in French', { name: 'Claire Petit', email: 'claire.petit@example.com', phone: '0611000007', whatsapp_opt_in: false, message: "Bonjour, je souhaite un devis pour la rénovation complète d'une salle de bain de 6 m². Budget autour de 12 000 euros." }],
  ['Question', { name: 'Lucy Grant', email: 'lucy.grant@example.com', phone: '', whatsapp_opt_in: false, message: 'Hi, do you work in the Essonne area, and are you open on Saturdays?' }],
  ['Advert', { name: 'Growth Team', email: 'sales@seo.example', phone: '', whatsapp_opt_in: false, message: 'We offer guaranteed ranking on page one of Google. Buy 500 backlinks for your roofing website today, limited offer.' }],
];
const CATEGORY = { urgent: 'urgent', quote_request: 'quote request', general_enquiry: 'question', spam: 'spam' };
const WHATSAPP = {
  en: ([name, need]) => `Hello ${name}, we have received your message about ${need}. We will come back to you within one working day.`,
  fr: ([name, need]) => `Bonjour ${name}, nous avons bien reçu votre message : ${need}. Nous revenons vers vous sous un jour ouvré.`,
};
const $ = (id) => document.getElementById(id);
const form = $('form'), status = $('status');
let visit = '', crmDown = false;

const el = (tag, text, className) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (className) e.className = className; return e; };
const fill = (id, nodes, emptyText) => $(id).replaceChildren(...(nodes.length ? nodes : [el('p', emptyText, 'empty')]));
const time = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const seconds = (n) => (n === '' ? '-' : n < 0.1 ? 'under 0.1 s' : n + ' s');
const plain = (t) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** Slack markup: *bold* and <address|label>. The contact addresses are not real, so labels stay plain text. */
function slackText(text) {
  const box = el('div', undefined, 'message');
  for (const part of text.replace(/<[^|>]*\|([^>]*)>/g, '($1)').split(/(\*[^*\n]+\*)/)) box.append(/^\*.+\*$/.test(part) ? el('b', plain(part.slice(1, -1))) : plain(part));
  return box;
}

const sorter = (model) => { $('sorter').textContent = model ? 'Claude sorts the messages.' : 'Keyword rules sort the messages here; client installations use Claude.'; };

function draw(s) {
  visit = s.visit; crmDown = s.crm_down;
  sorter(s.model);
  $('steps').replaceChildren(...s.steps.map((x) => { const li = el('li', `${x.name} · ${x.ms < 1000 ? x.ms + ' ms' : (x.ms / 1000).toFixed(1) + ' s'}`); if (x.failed) { li.className = 'failed'; li.textContent += ' · failed'; } return li; }));
  const newest = s.leads[0];
  $('took').textContent = newest && newest.reply_seconds !== '' ? `· customer answered in ${seconds(newest.reply_seconds)}` : '';
  const mails = s.mail.map((m) => { const d = el('div', undefined, 'message'); d.append(el('span', `Email to ${m.to}, ${time(m.at)}`, 'tag'), el('b', m.subject, 'subject'), m.text.trim()); return { at: m.at, d }; });
  const chats = s.whatsapp.map((m) => { const d = el('div', undefined, 'message'); d.append(el('span', `WhatsApp to +${m.to}, ${time(m.at)}`, 'tag'), WHATSAPP[m.language](m.words)); return { at: m.at, d }; });
  fill('mail', [...mails, ...chats].sort((a, b) => b.at - a.at).map((x) => x.d), newest?.category === 'spam' ? 'No reply: adverts get none.' : 'No message yet.');
  fill('slack', s.slack.map((m) => { const d = slackText(m.text); d.prepend(el('span', time(m.at), 'tag')); return d; }), newest && !s.busy ? 'No alert: nobody needs to act on this at once.' : 'No alert yet.');
  $('sheet').replaceChildren(...s.leads.map((l) => {
    const tr = el('tr');
    tr.append(el('td', l.name), el('td', CATEGORY[l.category] || '…'), el('td', l.score), el('td', l.owner || '-'), el('td', seconds(l.reply_seconds)),
      el('td', l.crm || '…', l.crm === 'saved' ? 'good' : l.crm === 'failed' ? 'bad' : ''), el('td', l.status));
    return tr;
  }));
  fill('contacts', s.contacts.map((c) => { const d = el('div', undefined, 'message'); d.append(el('b', [c.firstname, c.lastname].filter(Boolean).join(' ')), `  ${c.email || c.phone}\n${c.leadflow_status}${c.leadflow_category ? ', ' + CATEGORY[c.leadflow_category] + ', ' + c.leadflow_score + '/100' : ''}${c.leadflow_owner ? ', owner ' + c.leadflow_owner : ''}`); return d; }),
    s.crm_down ? 'HubSpot refuses the login. The lead is safe in the sheet.' : 'No contact yet.');
  $('crm').textContent = crmDown ? 'Restore HubSpot' : 'Cut off HubSpot';
  $('crm').disabled = $('day').disabled = s.busy;
  form.querySelector('.main').disabled = s.busy;
}

async function ask(path, body) {
  const r = await fetch('/api/' + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const data = await r.json();
  if (!r.ok) throw new Error(data.error);
  return data;
}
async function follow(first) {
  let s = first;
  draw(s);
  while (s.busy) { await new Promise((r) => setTimeout(r, 500)); s = await ask('visit/' + visit); draw(s); }
  return s;
}
async function act(message, path, body, after) {
  const button = form.querySelector('.main');
  button.disabled = $('crm').disabled = $('day').disabled = true;
  status.textContent = message;
  try { const s = await follow(await ask(path, body)); status.textContent = after(s); }
  catch (e) { status.textContent = e.message; button.disabled = false; $('crm').disabled = $('day').disabled = !visit; }
}

for (const [label, values] of EXAMPLES) {
  const button = el('button', label);
  button.type = 'button';
  button.addEventListener('click', () => { for (const [k, v] of Object.entries(values)) { const field = form.elements[k]; if (field.type === 'checkbox') field.checked = v; else field.value = v; } });
  $('examples').append(button);
}
form.addEventListener('submit', (event) => {
  event.preventDefault();
  const lead = Object.fromEntries(new FormData(form));
  if (!lead.email && !lead.phone) { status.textContent = 'Please give an email or a phone number.'; return; }
  act('Sending…', 'lead/' + visit, { lead: { ...lead, whatsapp_opt_in: 'whatsapp_opt_in' in lead, submission_id: crypto.randomUUID() } }, (s) => (s.crm_down ? 'Answered, although HubSpot is off. Now restore it.' : 'Done.'));
});
$('crm').addEventListener('click', () => act(crmDown ? 'Restoring…' : 'Cutting off…', 'crm/' + visit, { down: !crmDown }, (s) => (s.crm_down ? 'HubSpot now refuses every call. Send another enquiry.' : 'HubSpot works again and missing leads were filled in. This job normally runs every 5 minutes.')));
$('day').addEventListener('click', () => act('Checking for forgotten leads…', 'day/' + visit, {}, (s) => (s.leads.some((l) => l.reminded) ? 'Leads nobody touched got a reminder on Slack. This check normally runs every hour.' : 'Nothing to remind about.')));
fetch('/healthz').then((r) => r.json()).then((h) => { if (!visit) sorter(h.model); }).catch(() => {});

// The public sample site: a visitor sends an enquiry and sees what LeadFlow did with it.
// Every visitor gets their own sandbox and their own copy of the workflows, kept in memory only and dropped after half an hour.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { IDS, buildWorkflows, completeConfig } from '../src/build.mjs';
import { credentials } from '../scripts/provision.mjs';
import { startSandbox } from '../sandbox/server.mjs';
import { read } from './mail.mjs';
import { createRunner, readBody } from './runner.mjs';

const file = (name) => fs.readFileSync(new URL(name, import.meta.url));
const profile = JSON.parse(file('../config/home-services.json'));
const PAGES = { '/': ['text/html; charset=utf-8', file('page.html')], '/page.css': ['text/css', file('page.css')], '/page.js': ['text/javascript', file('page.js')] };
const KEY = process.env.ANTHROPIC_API_KEY || '';
const LIMITS = { visits: 40, idle: 30 * 60e3, leadsPerHour: 20, leadsPerVisit: 12, modelCallsPerDay: Number(process.env.MODEL_CALLS_PER_DAY || 200) };

const visits = new Map(), recent = new Map();
let model = { day: '', calls: 0 };
const modelLeft = () => { const day = new Date().toISOString().slice(0, 10); if (model.day !== day) model = { day, calls: 0 }; return Boolean(KEY) && model.calls < LIMITS.modelCallsPerDay; };

const STEPS = {
  'Save raw lead': 'Saved to the sheet', 'CRM: raw record': 'Raw contact in the CRM', 'Ask Claude': 'Sorted and scored', 'Save result': 'Owner chosen', 'Send email': 'Email reply sent',
  'Send WhatsApp': 'WhatsApp reply sent', 'Save reply': 'Reply noted', 'CRM: qualified lead': 'CRM contact updated', 'Alert the owner': 'Owner alerted on Slack', 'Save final state': 'Run logged', 'Alert staff': 'Problem reported on Slack',
};

async function newVisit() {
  const oldest = [...visits.values()].sort((a, b) => a.seen - b.seen);
  if (visits.size >= LIMITS.visits) drop(oldest[0]);
  const box = await startSandbox();
  const at = (name) => `http://127.0.0.1:${box.port}/${name}`;
  const real = modelLeft();
  const env = {
    SHEETS_WEB_APP_URL: at('sheets'), SHEETS_API_KEY: 'sandbox-sheets-key', HUBSPOT_BASE_URL: at('hubspot'), HUBSPOT_TOKEN: 'sandbox-hubspot', HUBSPOT_PORTAL_ID: '1',
    SLACK_BASE_URL: at('slack'), SLACK_BOT_TOKEN: 'sandbox-slack', WHATSAPP_BASE_URL: at('whatsapp'), WHATSAPP_TOKEN: 'sandbox-whatsapp', WHATSAPP_PHONE_NUMBER_ID: '42',
    ANTHROPIC_API_KEY: real ? KEY : 'sandbox-anthropic', ...(real ? {} : { ANTHROPIC_BASE_URL_LEADFLOW: at('anthropic') }),
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(box.smtpPort), SMTP_SECURE: 'false', MAIL_FROM: 'hello@toit-pierre.example', OPS_EMAIL: 'ops@toit-pierre.example',
  };
  const visit = { id: randomUUID(), box, real, seen: Date.now(), sent: 0, steps: [], crmDown: false };
  visit.runner = createRunner({
    flows: buildWorkflows(completeConfig(profile, env)), credentials: credentials(env),
    onStep({ flow, node, ms, error, result }) {
      if (node.name === 'Call anthropic' && real) model.calls++;
      if ([IDS.form, IDS.process].includes(flow.id) && STEPS[node.name] && !node.type.endsWith('.code')) visit.steps.push({ name: STEPS[node.name], ms, failed: Boolean(error || result?.error) });
    },
    onError: (e, flow) => console.error(`${flow.name} stopped at ${e.step}: ${e.message}`),
  });
  visits.set(visit.id, visit);
  return visit;
}
function drop(visit) { visits.delete(visit.id); visit.box.stop(); }
setInterval(() => {
  const now = Date.now();
  for (const v of visits.values()) if (now - v.seen > LIMITS.idle) drop(v);
  for (const [ip, times] of recent) { const kept = times.filter((t) => now - t < 3600e3); kept.length ? recent.set(ip, kept) : recent.delete(ip); }
}, 60e3).unref();

const show = (visit) => {
  const s = visit.box.view();
  return {
    visit: visit.id, busy: visit.runner.busy(), model: visit.real, crm_down: visit.crmDown, steps: visit.steps,
    leads: s.leads.map((l) => ({ id: l.lead_id, at: l.received_at, name: l.name, category: l.category, score: l.score, reason: l.reason, owner: l.owner, status: l.status, reply_seconds: l.reply_seconds, crm: l.crm_status, reminded: Boolean(l.reminder_1_at) })).reverse(),
    contacts: s.hubspot.map((c) => c.properties).reverse(),
    slack: s.slack.map((m) => ({ at: m.at, text: m.text })).reverse(),
    mail: s.mail.map((m) => ({ at: m.at, ...read(m.raw) })).reverse(),
    whatsapp: s.whatsapp.map((m) => ({ at: m.at, to: m.to, language: m.template.language.code, words: m.template.components[0].parameters.map((p) => p.text) })).reverse(),
  };
};
const hoursAgo = (n) => new Date(Date.now() - n * 3600e3).toISOString();

const actions = {
  async lead(visit, req, input) {
    const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress;
    const times = (recent.get(ip) || []).filter((t) => Date.now() - t < 3600e3);
    if (times.length >= LIMITS.leadsPerHour) return [429, { error: 'That is a lot of enquiries. Please come back in an hour.' }];
    visit ||= await newVisit();
    if (visit.sent >= LIMITS.leadsPerVisit) return [429, { error: 'This visit has reached its limit. Reload the page to start again.' }];
    if (visit.runner.busy()) return [409, { error: 'The last enquiry is still being processed.' }];
    recent.set(ip, [...times, Date.now()]);
    visit.sent++; visit.steps = [];
    const raw = Buffer.from(JSON.stringify({ ...input.lead, submission_id: input.lead?.submission_id || randomUUID(), sample_data: true }));
    const { answer } = visit.runner.webhook('POST', 'leadflow-form', { headers: { 'content-type': 'application/json' }, raw });
    const { status, body } = await answer;
    const said = JSON.parse(body);
    return [status, said.ok ? show(visit) : { error: 'Not accepted: ' + (said.problems || ['please try again']).join(', ') + '.' }];
  },
  async crm(visit, req, input) {
    visit.crmDown = input.down === true;
    visit.box.setFaults(visit.crmDown ? { hubspot: { status: 401, message: 'Authentication credentials not found' } } : {});
    if (!visit.crmDown) {
      visit.steps = [];
      // The recovery job waits ten minutes before touching a lead. Here the visitor should not have to.
      for (const l of visit.box.view().leads) if (l.crm_status === 'failed') visit.box.edit(l.lead_id, { claimed_at: hoursAgo(1) });
      await visit.runner.run(IDS.recovery, 'Schedule').catch(() => {});
    }
    return [200, show(visit)];
  },
  async day(visit) {
    for (const l of visit.box.view().leads) if (l.status === 'qualified') visit.box.edit(l.lead_id, { qualified_at: hoursAgo(l.reminder_1_at ? 73 : 25) });
    await visit.runner.run(IDS.followup, 'Schedule').catch(() => {});
    return [200, show(visit)];
  },
};

const HEADERS = { 'content-security-policy': "default-src 'self'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-cache' };
const server = http.createServer(async (req, res) => {
  const reply = (status, type, body) => { res.writeHead(status, { 'content-type': type, ...HEADERS }); res.end(req.method === 'HEAD' ? undefined : body); };
  const json = (status, body) => reply(status, 'application/json', JSON.stringify(body));
  try {
    const { pathname } = new URL(req.url, 'http://x');
    if (['GET', 'HEAD'].includes(req.method) && PAGES[pathname]) return reply(200, ...PAGES[pathname]);
    if (pathname === '/healthz') return json(200, { status: 'ok', model: modelLeft() });
    const [, api, name, id] = pathname.split('/');
    const visit = visits.get(id);
    if (visit) visit.seen = Date.now();
    if (api !== 'api') return json(404, { error: 'Not found' });
    if (req.method === 'GET' && name === 'visit') return visit ? json(200, show(visit)) : json(404, { error: 'This visit has ended.' });
    if (req.method !== 'POST' || !Object.hasOwn(actions, name)) return json(404, { error: 'Not found' });
    if (!/^application\/json/.test(req.headers['content-type'] || '')) return json(415, { error: 'Send JSON.' });
    const input = JSON.parse((await readBody(req, 16e3)).toString() || '{}');
    if (!visit && name !== 'lead') return json(404, { error: 'This visit has ended.' });
    return json(...await actions[name](visit, req, input));
  } catch (e) {
    if (e instanceof SyntaxError || e.message === 'too large') return json(400, { error: 'The request could not be read.' });
    console.error(e); json(500, { error: 'Something went wrong. Please try again.' });
  }
}).listen(Number(process.env.PORT || 10000), '0.0.0.0', () => console.log('LeadFlow sample site on ' + server.address().port));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));

// Builds the n8n workflow files in workflows/ from the library code in src/lib.
// The same functions are unit tested in tests/, so what is tested is what runs in n8n.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const at = (p) => fileURLToPath(new URL(p, import.meta.url));
const lib = (...names) => names.map((n) => fs.readFileSync(at(`./lib/${n}.js`), 'utf8')).join('\n');

export const IDS = {
  config: 'leadflowConfig01', http: 'leadflowHttp0001', alert: 'leadflowAlert001', crm: 'leadflowCrm00001',
  intake: 'leadflowIntake01', process: 'leadflowProcess1', form: 'leadflowForm0001', whatsapp: 'leadflowWhats001',
  followup: 'leadflowFollow01', recovery: 'leadflowRecover1', health: 'leadflowHealth01', error: 'leadflowErrors01',
  migration: 'leadflowMigrate1',
};
export const CREDENTIALS = {
  sheets: { id: 'lfCredSheets0001', name: 'LeadFlow ledger key', type: 'httpQueryAuth' },
  hubspot: { id: 'lfCredHubspot001', name: 'LeadFlow HubSpot token', type: 'httpHeaderAuth' },
  dynamics: { id: 'lfCredDynamics01', name: 'LeadFlow Dynamics 365 app', type: 'oAuth2Api' },
  slack: { id: 'lfCredSlack00001', name: 'LeadFlow Slack bot token', type: 'httpHeaderAuth' },
  whatsapp: { id: 'lfCredWhatsapp01', name: 'LeadFlow WhatsApp token', type: 'httpHeaderAuth' },
  anthropic: { id: 'lfCredAnthropic1', name: 'LeadFlow Anthropic key', type: 'httpHeaderAuth' },
  smtp: { id: 'lfCredSmtp000001', name: 'LeadFlow mail server', type: 'smtp' },
  whatsappSecret: { id: 'lfCredWaSecret01', name: 'LeadFlow WhatsApp app secret', type: 'crypto' },
};

class Flow {
  constructor(key, name, { errors = true } = {}) {
    this.doc = {
      id: IDS[key], name, active: false, nodes: [], connections: {}, pinData: {},
      settings: { executionOrder: 'v1', callerPolicy: 'workflowsFromSameOwner', ...(errors ? { errorWorkflow: IDS.error } : {}) },
    };
    this.key = key;
  }
  node(name, type, typeVersion, parameters, extra = {}) {
    const n = this.doc.nodes.length;
    this.doc.nodes.push({ id: `${this.doc.id}-${n + 1}`, name, type: `n8n-nodes-base.${type}`, typeVersion, position: [220 * (n % 9), 200 * Math.floor(n / 9)], parameters, ...extra });
    return this;
  }
  start() { return this.node('Start', 'executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' }); }
  code(name, js, libs = []) { return this.node(name, 'code', 2, { jsCode: (libs.length ? lib(...libs) + '\n\n' : '') + '// ---- this step ----\n' + js.trim() }); }
  call(name, key) {
    return this.node(name, 'executeWorkflow', 1.2, { workflowId: { __rl: true, mode: 'id', value: IDS[key] }, mode: 'each', options: { waitForSubWorkflow: true } });
  }
  when(name, expression) {
    return this.node(name, 'if', 2.2, {
      conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 }, combinator: 'and',
        conditions: [{ id: name, leftValue: `={{ ${expression} }}`, rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }] }, options: {} });
  }
  email(name, from) {
    return this.node(name, 'emailSend', 2.1, {
      fromEmail: `={{ ${from}.from }}`, toEmail: `={{ ${from}.to }}`, subject: `={{ ${from}.subject }}`,
      emailFormat: 'both', text: `={{ ${from}.text }}`, html: `={{ ${from}.html }}`, options: { appendAttribution: false },
    }, { credentials: credential('smtp'), onError: 'continueRegularOutput', retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 });
  }
  /** link('A', 'B', 'C') chains nodes. An array fans one node out to its numbered outputs. */
  link(...names) {
    for (let i = 0; i < names.length - 1; i++) this.wire(names[i], 0, names[i + 1]);
    return this;
  }
  wire(from, output, to) {
    const main = ((this.doc.connections[from] ||= { main: [] }).main);
    while (main.length <= output) main.push([]);
    main[output].push({ node: to, type: 'main', index: 0 });
    return this;
  }
  branch(name, yes, no) { this.wire(name, 0, yes); if (no) this.wire(name, 1, no); return this; }
}
const credential = (key) => ({ [CREDENTIALS[key].type]: { id: CREDENTIALS[key].id, name: CREDENTIALS[key].name } });
const webhook = (flow, name, method, path, options = {}) =>
  flow.node(name, 'webhook', 2, { httpMethod: method, path, responseMode: 'responseNode', options }, { webhookId: `${path}-${method.toLowerCase()}` });
const respond = (flow, name, body, code, type = 'json') =>
  flow.node(name, 'respondToWebhook', 1.4, { respondWith: type, responseBody: body, options: { responseCode: code } });
const cron = (flow, expression) => flow.node('Schedule', 'scheduleTrigger', 1.2, { rule: { interval: [{ field: 'cronExpression', expression }] } });

export function buildWorkflows(config) {
  const flows = [];
  const add = (f) => (flows.push(f.doc), f);

  // ---- Config: the one place settings live. scripts/provision.mjs rewrites this step. ----
  add(new Flow('config', 'LeadFlow: Settings')).start()
    .code('Settings', `return [{ json: { config: ${JSON.stringify(config, null, 2)} } }];`).link('Start', 'Settings');

  // ---- HTTP: every outside call goes through here, so retry and error rules are the same everywhere. ----
  {
    const f = add(new Flow('http', 'LeadFlow: Call a service')).start();
    const targets = ['sheets', 'hubspot', 'dynamics', 'dynamics_get', 'slack', 'whatsapp', 'anthropic'];
    f.node('Which service', 'switch', 3.2, {
      mode: 'rules', options: { fallbackOutput: 'none' },
      rules: { values: targets.map((t) => ({
        outputKey: t, renameOutput: true,
        conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 }, combinator: 'and',
          conditions: [{ id: t, leftValue: "={{ $('Start').first().json.request.service + ($('Start').first().json.request.method === 'GET' ? '_get' : '') }}", rightValue: t, operator: { type: 'string', operation: 'equals' } }] },
      })) },
    });
    f.link('Start', 'Which service');
    targets.forEach((target, i) => {
      const service = target.replace('_get', '');
      const generic = CREDENTIALS[service].type;
      const get = target.endsWith('_get');
      f.node(`Call ${target}`, 'httpRequest', 4.2, {
        method: get ? 'GET' : "={{ $('Start').first().json.request.method }}",
        url: `={{ $('Start').first().json.config.services.${service} + ($('Start').first().json.request.path || '') }}`,
        authentication: 'genericCredentialType', genericAuthType: generic,
        ...(service === 'anthropic' ? { sendHeaders: true, headerParameters: { parameters: [{ name: 'anthropic-version', value: '2023-06-01' }] } } : {}),
        ...(get ? {} : { sendBody: true, specifyBody: 'json', jsonBody: "={{ JSON.stringify($('Start').first().json.request.body) }}" }),
        options: { timeout: service === 'sheets' ? 25000 : 10000, response: { response: { fullResponse: true, neverError: true } } },
      }, { credentials: credential(service), onError: 'continueRegularOutput' });
      f.wire('Which service', i, `Call ${target}`).link(`Call ${target}`, 'Did it work');
    });
    f.code('Did it work', `return [{ json: assess($input.first().json, $('Start').first().json.request, $runIndex + 1) }];`, ['http'])
      .when('Try again', '$json.retry')
      .node('Back off', 'wait', 1.1, { resume: 'timeInterval', amount: '={{ $json.wait_seconds }}', unit: 'seconds' }, { webhookId: 'leadflow-backoff' })
      .node('Done', 'noOp', 1, {})
      .link('Did it work', 'Try again').branch('Try again', 'Back off', 'Done').link('Back off', 'Which service');
  }

  // ---- Alert: Slack first, email if Slack is down. Fails loudly if both are down. ----
  add(new Flow('alert', 'LeadFlow: Alert staff', { errors: false })).start()
    .code('Write alert', `
const { config, alert } = $input.first().json;
const link = alert.link ? '\\n<' + alert.link + '|Open the record>' : '';
return [{ json: { config, request: { service: 'slack', method: 'POST', path: '/api/chat.postMessage', body: {
  channel: config.slack_channel, unfurl_links: false, text: '*' + escapeSlack(alert.title) + '*\\n' + alert.lines.join('\\n') + link } } } }];`, ['messages'])
    .call('Post to Slack', 'http').when('Slack worked', '$json.ok').node('Alerted', 'noOp', 1, {})
    .code('Write email', `
const { config, alert } = $('Start').first().json;
const text = [alert.title, ...alert.lines, alert.link, '', 'Sent by email because Slack failed: ' + $input.first().json.error].join('\\n');
return [{ json: { from: config.email.from, to: config.email.ops, subject: '[LeadFlow] ' + alert.title, text, html: '<pre>' + escapeHtml(text) + '</pre>' } }];`, ['messages'])
    .email('Email staff', '$json')
    .code('Check email', `
if ($input.first().json.error) throw new Error('Alert could not be delivered by Slack or email: ' + $('Write email').first().json.subject);
return [{ json: { ok: true } }];`)
    .link('Start', 'Write alert', 'Post to Slack', 'Slack worked').branch('Slack worked', 'Alerted', 'Write email').link('Write email', 'Email staff', 'Check email');

  // ---- CRM: find, then create or update. Never creates before looking. ----
  add(new Flow('crm', 'LeadFlow: Save to CRM')).start()
    .code('Look for the person', `
const { config, lead } = $input.first().json;
const request = CRM[config.crm].find(lead, config);
if (request) request.max_attempts = 2;
return [{ json: { config, request } }];`, ['messages', 'crm'])
    .when('Need to search', '$json.request !== null').call('Search CRM', 'http')
    .code('Create or update', `
const { config, lead, qualified } = $('Start').first().json;
const searched = $('Look for the person').first().json.request !== null;
const found = searched ? $input.first().json : null;
// If the search failed we do not know whether the person exists, so writing could create a duplicate.
if (found && !found.ok) return [{ json: { write: false, error: found.error } }];
const id = lead.crm_id || (found ? CRM[config.crm].foundId(found.data) : '');
const request = { ...CRM[config.crm].write(lead, config, qualified, id), max_attempts: 2 };
return [{ json: { write: true, id, config, request } }];`, ['messages', 'crm'])
    .when('Safe to write', '$json.write').call('Write to CRM', 'http')
    .code('Already there', `
const { config, lead, qualified } = $('Start').first().json;
const id = CRM[config.crm].conflictId($input.first().json);
return [{ json: id ? { conflict: true, id, config, request: { ...CRM[config.crm].write(lead, config, qualified, id), max_attempts: 2 } } : { conflict: false, ...$input.first().json } }];`, ['messages', 'crm'])
    .when('Update instead', '$json.conflict').call('Update existing', 'http')
    .code('CRM result', `
const { config, lead } = $('Start').first().json;
const r = $input.first().json;
const plan = $('Create or update').first().json;
let id = plan.id;
if ($('Already there').isExecuted && $('Already there').first().json.conflict) id = $('Already there').first().json.id;
if (r.ok) id = CRM[config.crm].writtenId(r, id, lead);
return [{ json: r.ok
  ? { crm_system: config.crm, crm_status: 'saved', crm_id: id, crm_link: CRM[config.crm].link(id, config), error: '' }
  : { crm_system: config.crm, crm_status: 'failed', crm_id: lead.crm_id || '', crm_link: lead.crm_link || '', error: r.error } }];`, ['messages', 'crm'])
    .link('Start', 'Look for the person', 'Need to search').branch('Need to search', 'Search CRM', 'Create or update')
    .link('Search CRM', 'Create or update', 'Safe to write').branch('Safe to write', 'Write to CRM', 'CRM result')
    .link('Write to CRM', 'Already there', 'Update instead').branch('Update instead', 'Update existing', 'CRM result').link('Update existing', 'CRM result');

  // ---- Intake: gives the lead a stable id and saves it before anything else. ----
  add(new Flow('intake', 'LeadFlow: Save raw lead')).start()
    .node('Stable id', 'crypto', 2, { action: 'hash', type: 'SHA256', value: "={{ $json.lead.source + ':' + $json.lead.message_id }}", dataPropertyName: 'hash', encoding: 'hex' })
    .code('Raw row', `
const { config, lead, hash } = $input.first().json;
lead.lead_id = uuidFromHash(hash);
return [{ json: { config, lead, request: { service: 'sheets', method: 'POST', repeatable: true, body: {
  action: 'save_raw', lead, crm_system: config.crm, min_minutes_between_replies: config.min_minutes_between_replies } } } }];`, ['lead'])
    .call('Save row', 'http')
    .code('Saved', `
const { config, lead } = $('Raw row').first().json;
const r = $input.first().json;
// If the sheet is down the lead still goes to the CRM and into the alert below.
if (!r.ok) return [{ json: { config, lead, saved: false, is_new: true, appended: false, recent_contact: false,
  alert: errorAlert('a new lead could not be saved to the sheet', r.error, lead, config) } }];
return [{ json: { config, lead: r.data.lead, saved: true, is_new: r.data.is_new, appended: r.data.appended, recent_contact: Boolean(r.data.recent_contact) } }];`, ['messages'])
    .when('Sheet failed', '!$json.saved').call('Alert staff', 'alert')
    .code('Raw lead', `return [{ json: $('Saved').first().json }];`)
    .link('Start', 'Stable id', 'Raw row', 'Save row', 'Saved', 'Sheet failed').branch('Sheet failed', 'Alert staff', 'Raw lead').link('Alert staff', 'Raw lead');

  // ---- Process: the main pipeline. ----
  {
    const f = add(new Flow('process', 'LeadFlow: Qualify and answer')).start();
    f.code('Unqualified', `
const { config, lead } = $input.first().json;
return [{ json: { config, lead, qualified: false } }];`)
      .call('CRM: raw record', 'crm')
      .code('Prepare AI', `
const start = $('Start').first().json;
const crm = $input.first().json;
const lead = { ...start.lead, crm_system: crm.crm_system, crm_status: crm.crm_status, crm_id: crm.crm_id, crm_link: crm.crm_link };
// A lead being recovered keeps the result it already has.
const known = start.recovery && lead.category ? { category: lead.category, score: lead.score, reason: lead.reason, language: lead.language, summary: lead.summary, review_flag: lead.review_flag } : null;
return [{ json: { config: start.config, lead, known, crm_error: crm.error,
  request: { service: 'anthropic', method: 'POST', path: '/v1/messages', repeatable: true, max_attempts: 3, body: classificationRequest(lead, start.config) } } }];`, ['classify'])
      .when('Needs AI', '$json.known === null').call('Ask Claude', 'http')
      .code('Check answer', `
const result = readClassification($input.first().json);
const attempt = $runIndex + 1;
// One more try if the answer broke the schema. Connection errors were already retried.
const again = Boolean(result.problem) && $input.first().json.ok && attempt < 2;
return [{ json: { ...$('Prepare AI').first().json, result, again } }];`, ['classify'])
      .when('Ask once more', '$json.again')
      .code('Apply rules', `
const { config, lead, known, result } = $input.first().json;
const final = known || (result.value ? applyRules(result.value, config) : fallbackClassification(lead, result.problem));
const fields = { category: final.category, score: final.score, reason: final.reason, language: final.language, summary: final.summary,
  review_flag: final.review_flag, crm_system: lead.crm_system, crm_status: lead.crm_status, crm_id: lead.crm_id, crm_link: lead.crm_link };
return [{ json: { config, final, lead: { ...lead, ...fields }, problem: result && !result.value ? result.problem : '',
  request: { service: 'sheets', method: 'POST', repeatable: true, body: { action: 'update', lead, fields, owners: final.category === 'spam' ? [] : config.owners.map((o) => o.name) } } } }];`, ['classify'])
      .call('Save result', 'http')
      .code('Plan replies', `
const step = $('Apply rules').first().json;
const saved = $input.first().json;
const lead = { ...step.lead, ...(saved.ok ? saved.data.lead : {}) };
// If the sheet is down, still give the lead an owner, spread by id.
if (!lead.owner && step.final.category !== 'spam') lead.owner = step.config.owners[parseInt(lead.lead_id.slice(0, 4), 16) % step.config.owners.length].name;
const plan = planReplies(lead, step.final, { recent_contact: $('Start').first().json.recent_contact }, step.config);
if (plan.email) plan.email.from = step.config.email.from;
return [{ json: { config: step.config, final: step.final, lead, plan, sheet_error: saved.ok ? '' : saved.error,
  request: { service: 'whatsapp', method: 'POST', path: '/' + step.config.whatsapp.phone_number_id + '/messages', body: plan.whatsapp } } }];`, ['messages'])
      .when('Has email', '$json.plan.email !== null').email('Send email', '$json.plan.email')
      .when('Has WhatsApp', "$('Plan replies').first().json.plan.whatsapp !== null")
      .code('WhatsApp message', `return [{ json: $('Plan replies').first().json }];`)
      .call('Send WhatsApp', 'http')
      .code('Record replies', `
const step = $('Plan replies').first().json;
const channels = [], errors = [];
if ($('Send email').isExecuted) { const r = $('Send email').first().json; r.error ? errors.push('email reply: ' + (r.error.message || r.error)) : channels.push('email'); }
if ($('Send WhatsApp').isExecuted) { const r = $('Send WhatsApp').first().json; r.ok ? channels.push('whatsapp') : errors.push('WhatsApp reply: ' + r.error); }
const fields = {};
if (channels.length) {
  const now = new Date();
  Object.assign(fields, { replied_at: now.toISOString(), reply_channels: channels.join(', '), reply_seconds: Math.round((now - new Date(step.lead.received_at)) / 100) / 10 });
}
return [{ json: { config: step.config, lead: { ...step.lead, ...fields, status: statusFor(step.final.category) }, reply_fields: fields, reply_errors: errors, qualified: true,
  request: { service: 'sheets', method: 'POST', repeatable: true, body: { action: 'update', lead: step.lead, fields } } } }];`, ['classify'])
      .call('Save reply', 'http')
      .code('Qualified', `return [{ json: $('Record replies').first().json }];`)
      .call('CRM: qualified lead', 'crm')
      .code('Is it hot', `
const step = $('Record replies').first().json;
const crm = $input.first().json;
const final = $('Plan replies').first().json.final;
const lead = { ...step.lead, crm_status: crm.crm_status, crm_id: crm.crm_id, crm_link: crm.crm_link };
const callNeeded = Boolean($('Plan replies').first().json.plan.call_needed);
const hot = final.category !== 'spam' && (callNeeded || final.category === 'urgent' || final.score >= step.config.alert_min_score) && !lead.alerted_at;
return [{ json: { config: step.config, lead, final, hot, crm_error: crm.error, alert: hotLeadAlert(lead, final, step.config, callNeeded) } }];`, ['messages'])
      .when('Alert owner', '$json.hot').call('Alert the owner', 'alert')
      .code('Finish', `
const start = $('Start').first().json;
const step = $('Is it hot').first().json;
const plan = $('Plan replies').first().json;
const replies = $('Record replies').first().json;
const now = new Date().toISOString();
const rules = $('Apply rules').first().json;
const errors = [step.crm_error && 'CRM: ' + step.crm_error, plan.sheet_error && 'Sheet: ' + plan.sheet_error, rules.problem && 'AI: ' + rules.problem, ...replies.reply_errors].filter(Boolean);
const { lead, final } = step;
const fields = { status: lead.status, crm_status: lead.crm_status, crm_id: lead.crm_id, crm_link: lead.crm_link, last_error: errors.join(' | ') };
if (step.hot) fields.alerted_at = now;
if (lead.status === 'qualified' && !lead.qualified_at) fields.qualified_at = now;
if (replies.reply_errors.length) fields.review_flag = 'reply_failed';
else if (plan.plan.call_needed) fields.review_flag = 'call_needed';
const actions = [lead.replied_at && lead.reply_channels && 'reply: ' + lead.reply_channels, plan.plan.skipped && 'no reply: ' + plan.plan.skipped,
  'CRM: ' + lead.crm_status, lead.owner && 'owner: ' + lead.owner, step.hot && 'owner alerted'].filter(Boolean);
const log = { timestamp: now, lead_id: lead.lead_id, workflow: start.recovery ? 'recovery' : 'new lead',
  input_summary: lead.source + ', ' + String(lead.message).length + ' characters', steps: 'saved, CRM raw, AI, reply, CRM qualified' + (step.hot ? ', alert' : ''),
  result: final.category + ' ' + final.score + '/100', actions: actions.join('; '), errors: errors.join(' | ') };
// While a CRM outage is being retried every few minutes, one alert is enough.
const toReport = start.recovery ? errors.filter((e) => !e.startsWith('CRM: ')) : errors;
return [{ json: { config: step.config, lead, errors, report: toReport.length > 0, alert: errorAlert('a lead needs attention', errors.join(' | '), lead, step.config),
  request: { service: 'sheets', method: 'POST', repeatable: true, body: { action: 'update', lead: { ...lead, ...fields }, fields, log } } } }];`, ['messages'])
      .call('Save final state', 'http')
      .when('Report problems', "$('Finish').first().json.report")
      .code('Problem alert', `return [{ json: $('Finish').first().json }];`)
      .call('Alert staff', 'alert')
      .link('Start', 'Unqualified', 'CRM: raw record', 'Prepare AI', 'Needs AI').branch('Needs AI', 'Ask Claude', 'Apply rules')
      .link('Ask Claude', 'Check answer', 'Ask once more').branch('Ask once more', 'Ask Claude', 'Apply rules')
      .link('Apply rules', 'Save result', 'Plan replies', 'Has email').branch('Has email', 'Send email', 'Has WhatsApp').link('Send email', 'Has WhatsApp')
      .branch('Has WhatsApp', 'WhatsApp message', 'Record replies').link('WhatsApp message', 'Send WhatsApp', 'Record replies', 'Save reply', 'Qualified', 'CRM: qualified lead', 'Is it hot', 'Alert owner')
      .branch('Alert owner', 'Alert the owner', 'Finish').link('Alert the owner', 'Finish', 'Save final state', 'Report problems').wire('Report problems', 0, 'Problem alert').link('Problem alert', 'Alert staff');
  }

  // ---- Entry point: web form and Tally ----
  {
    const f = add(new Flow('form', 'LeadFlow: Web form'));
    webhook(f, 'Form', 'POST', 'leadflow-form', { allowedOrigins: config.site_origin || '*' });
    f.call('Settings', 'config')
      .code('Read form', `
const { config } = $input.first().json;
return [{ json: { config, ...normaliseForm($('Form').first().json.body, config, new Date().toISOString()) } }];`, ['lead'])
      .when('Has content', '!$json.reject').call('Save raw lead', 'intake');
    respond(f, 'Accepted', "={{ JSON.stringify({ ok: true, lead_id: $json.lead.lead_id }) }}", 200);
    respond(f, 'Rejected', "={{ JSON.stringify({ ok: false, problems: $json.problems }) }}", 400);
    f.when('New and not a bot', "$('Save raw lead').first().json.is_new && !$('Read form').first().json.is_bot")
      .code('To process', `return [{ json: $('Save raw lead').first().json }];`)
      .call('Qualify and answer', 'process')
      .link('Form', 'Settings', 'Read form', 'Has content').branch('Has content', 'Save raw lead', 'Rejected')
      .link('Save raw lead', 'Accepted', 'New and not a bot', 'To process', 'Qualify and answer');
  }

  // ---- Entry point: WhatsApp Cloud API ----
  {
    const f = add(new Flow('whatsapp', 'LeadFlow: WhatsApp'));
    webhook(f, 'Verify request', 'GET', 'leadflow-whatsapp');
    f.call('Settings for verify', 'config')
      .code('Check token', `
const q = $('Verify request').first().json.query;
const ok = q['hub.mode'] === 'subscribe' && Boolean($input.first().json.config.whatsapp.verify_token) && q['hub.verify_token'] === $input.first().json.config.whatsapp.verify_token;
return [{ json: { code: ok ? 200 : 403, body: ok ? String(q['hub.challenge']) : 'forbidden' } }];`);
    respond(f, 'Answer verify', '={{ $json.body }}', '={{ $json.code }}', 'text');
    f.link('Verify request', 'Settings for verify', 'Check token', 'Answer verify');
    webhook(f, 'Message', 'POST', 'leadflow-whatsapp', { rawBody: true });
    f.node('Sign body', 'crypto', 2, { action: 'hmac', type: 'SHA256', binaryData: true, binaryPropertyName: 'data', dataPropertyName: 'signature', encoding: 'hex' }, { credentials: credential('whatsappSecret') })
      .call('Settings', 'config')
      .code('Read messages', `
const { config } = $input.first().json;
const sent = String($('Message').first().json.headers['x-hub-signature-256'] || '');
const trusted = sent === 'sha256=' + $('Sign body').first().json.signature;
return [{ json: { config, trusted, leads: trusted ? normaliseWhatsApp($('Message').first().json.body, config, new Date().toISOString()) : [] } }];`, ['lead'])
      .when('Has messages', '$json.leads.length > 0')
      .code('One item per message', `const { config, leads } = $input.first().json;\nreturn leads.map((lead) => ({ json: { config, lead } }));`)
      .call('Save raw lead', 'intake')
      .code('All saved', `return [{ json: { saved: $input.all().length } }];`);
    respond(f, 'Accepted', '{"ok":true}', 200);
    respond(f, 'No messages', "={{ JSON.stringify({ ok: $json.trusted }) }}", '={{ $json.trusted ? 200 : 401 }}');
    f.code('To process', `
// Several messages from one person arrive as one conversation: process it once, in its latest state.
const latest = new Map();
for (const { json } of $('Save raw lead').all()) if (json.is_new || json.appended) latest.set(json.lead.lead_id, { ...json, recent_contact: json.recent_contact || Boolean((latest.get(json.lead.lead_id) || {}).recent_contact) });
return [...latest.values()].map((json) => ({ json }));`)
      .call('Qualify and answer', 'process')
      .link('Message', 'Sign body', 'Settings', 'Read messages', 'Has messages').branch('Has messages', 'One item per message', 'No messages')
      .link('One item per message', 'Save raw lead', 'All saved', 'Accepted', 'To process', 'Qualify and answer');
  }

  // ---- Follow up: one reminder, then one final reminder. ----
  {
    const f = add(new Flow('followup', 'LeadFlow: Follow up reminders'));
    cron(f, config.schedules.followup).call('Settings', 'config')
      .code('Ask for due leads', `
const { config } = $input.first().json;
return [{ json: { config, request: { service: 'sheets', method: 'POST', repeatable: true, body: { action: 'followups', ...config.followup } } } }];`)
      .call('Find due leads', 'http')
      .code('Due leads', `
const r = $input.first().json;
if (!r.ok) throw new Error('Follow up check failed: ' + r.error);
return r.data.due.map((json) => ({ json }));`)
      .node('One at a time', 'splitInBatches', 3, { batchSize: 1, options: {} })
      .code('Ask CRM', `
const { config } = $('Settings').first().json;
return [{ json: { config, due: $input.first().json, request: CRM[config.crm].activity($input.first().json.lead) } }];`, ['messages', 'crm'])
      .call('Get activity', 'http')
      .code('Decide', `
const { config, due } = $('Ask CRM').first().json;
const r = $input.first().json;
const { lead, level, hours } = due;
const active = r.ok && CRM[config.crm].hasActivity(r.data, lead.qualified_at);
const now = new Date().toISOString();
const fields = active ? { status: 'contacted' } : level === 2 ? { reminder_2_at: now } : { reminder_1_at: now };
const alert = { title: (level === 2 ? 'Final reminder' : 'Reminder') + ': no activity on a lead for ' + hours + ' hours', link: lead.crm_link,
  lines: ['*Need:* ' + escapeSlack(lead.summary || String(lead.message).slice(0, 200)), '*Owner:* ' + escapeSlack(lead.owner), '*Score:* ' + lead.score,
    ...(r.ok ? [] : ['The CRM could not be checked (' + escapeSlack(r.error) + '), so this may already be handled.'])] };
const log = { timestamp: now, lead_id: lead.lead_id, workflow: 'follow up', input_summary: hours + ' hours since qualified', steps: 'checked CRM activity', result: active ? 'owner active' : 'no activity', actions: active ? 'marked contacted' : 'reminder ' + level + ' sent', errors: r.ok ? '' : r.error };
return [{ json: { config, active, alert, request: { service: 'sheets', method: 'POST', repeatable: true, body: { action: 'update', lead, fields, log } } } }];`, ['messages', 'crm'])
      .when('Owner is active', '$json.active').call('Send reminder', 'alert')
      .code('Mark lead', `return [{ json: $('Decide').first().json }];`).call('Save mark', 'http')
      .code('Marked', `
if (!$input.first().json.ok) throw new Error('Reminder state could not be saved: ' + $input.first().json.error);
return [{ json: {} }];`)
      .link('Schedule', 'Settings', 'Ask for due leads', 'Find due leads', 'Due leads', 'One at a time').wire('One at a time', 1, 'Ask CRM')
      .link('Ask CRM', 'Get activity', 'Decide', 'Owner is active').branch('Owner is active', 'Mark lead', 'Send reminder').link('Send reminder', 'Mark lead', 'Save mark', 'Marked', 'One at a time');
  }

  // ---- Recovery: finishes interrupted leads and fills the CRM once it works again. ----
  {
    const f = add(new Flow('recovery', 'LeadFlow: Recover unfinished leads'));
    cron(f, config.schedules.recovery).call('Settings', 'config')
      .code('Ask for unfinished', `
const { config } = $input.first().json;
return [{ json: { config, request: { service: 'sheets', method: 'POST', body: { action: 'claim_recovery', ...config.recovery } } } }];`)
      .call('Claim unfinished', 'http')
      .code('Unfinished leads', `
const r = $input.first().json;
if (!r.ok) throw new Error('Recovery check failed: ' + r.error);
const { config } = $('Settings').first().json;
return [...r.data.leads.map((lead) => ({ json: { config, lead, recovery: true, gave_up: false } })),
  ...r.data.exhausted.map((lead) => ({ json: { config, lead, gave_up: true, alert: errorAlert('a lead could not be processed after several tries', 'Please handle it by hand', lead, config) } }))];`, ['messages'])
      .when('Gave up', '$json.gave_up').call('Alert staff', 'alert').call('Qualify and answer', 'process')
      .link('Schedule', 'Settings', 'Ask for unfinished', 'Claim unfinished', 'Unfinished leads', 'Gave up').branch('Gave up', 'Alert staff', 'Qualify and answer');
  }

  // ---- Health: an uptime monitor calls this and alerts when it is not "ok". ----
  {
    const f = add(new Flow('health', 'LeadFlow: Health check'));
    webhook(f, 'Health', 'GET', 'leadflow-health');
    f.call('Settings', 'config')
      .code('Ping sheet', `const { config } = $input.first().json;\nreturn [{ json: { config, request: { service: 'sheets', method: 'POST', max_attempts: 1, body: { action: 'ping' } } } }];`)
      .call('Sheet', 'http')
      .code('Ping CRM', `const { config } = $('Settings').first().json;\nreturn [{ json: { config, request: { ...CRM[config.crm].ping(), max_attempts: 1 } } }];`, ['messages', 'crm'])
      .call('CRM', 'http')
      .code('Summary', `
const sheet = $('Sheet').first().json.ok, crm = $('CRM').first().json.ok;
return [{ json: { code: sheet && crm ? 200 : 503, body: { status: sheet && crm ? 'ok' : 'failing', sheet: sheet ? 'ok' : 'failing', crm: crm ? 'ok' : 'failing' } } }];`);
    respond(f, 'Answer', '={{ JSON.stringify($json.body) }}', '={{ $json.code }}');
    f.link('Health', 'Settings', 'Ping sheet', 'Sheet', 'Ping CRM', 'CRM', 'Summary', 'Answer');
  }

  // ---- Error handler: n8n runs this when any workflow above stops unexpectedly. ----
  add(new Flow('error', 'LeadFlow: Error handler', { errors: false }))
    .node('On error', 'errorTrigger', 1, {}).call('Settings', 'config')
    .code('Describe error', `
const { config } = $input.first().json;
const e = $('On error').first().json;
const run = e.execution || {};
const message = String((run.error && run.error.message) || (e.trigger && e.trigger.error && e.trigger.error.message) || 'unknown error').slice(0, 500);
const alert = { title: 'Problem: ' + e.workflow.name + ' stopped', link: run.url || '', lines: ['*Step:* ' + escapeSlack(run.lastNodeExecuted || 'start'), '*Error:* ' + escapeSlack(message), 'Leads already saved are retried automatically.'] };
const log = { timestamp: new Date().toISOString(), lead_id: '', workflow: e.workflow.name, input_summary: '', steps: 'stopped at ' + (run.lastNodeExecuted || 'start'), result: 'error', actions: 'staff alerted', errors: message };
return [{ json: { config, alert, request: { service: 'sheets', method: 'POST', body: { action: 'log', log } } } }];`, ['messages'])
    .call('Alert staff', 'alert').code('Log row', `return [{ json: $('Describe error').first().json }];`).call('Write log', 'http')
    .link('On error', 'Settings', 'Describe error', 'Alert staff', 'Log row', 'Write log');

  return flows;
}

/** Variant 1B: a 15 step Zap rebuilt step for step. Kept apart from the product: it has no AI and no owner logic. */
export function buildMigration(config) {
  const f = new Flow('migration', 'Migration: 15 step lead Zap');
  const wait = (name, amount) => f.node(name, 'wait', 1.1, { resume: 'timeInterval', ...amount }, { webhookId: 'migration-' + name.slice(0, 2).trim() });
  const step = (name, js, libs) => f.code(name, js, libs);
  webhook(f, '1 New form entry', 'POST', 'migration-form');
  respond(f, 'Received', '{"ok":true}', 200);
  f.call('Settings', 'config');
  step('2 Format name', `
const { config } = $input.first().json;
const body = $('1 New form entry').first().json.body || {};
const name = cleanText(body.name, 120).toLowerCase().replace(/(^|[\\s'-])\\p{L}/gu, (c) => c.toUpperCase());
return [{ json: { config, body, name } }];`, ['lead']);
  step('3 Format phone', `
const { config, body, name } = $input.first().json;
return [{ json: { config, lead: { lead_id: uuidFromHash($('Entry id').first().json.hash), message_id: cleanText(body.submission_id, 80), source: 'migration_form', received_at: new Date().toISOString(), status: 'received',
  name, email: cleanEmail(body.email), phone: cleanPhone(body.phone, config.phone_country_code), message: cleanText(body.message, 4000), sample_data: Boolean(config.sample_data) } } }];`, ['lead']);
  f.node('Entry id', 'crypto', 2, { action: 'hash', type: 'SHA256', value: "={{ 'migration:' + $('1 New form entry').first().json.body.submission_id }}", dataPropertyName: 'hash', encoding: 'hex' });
  f.when('4 Only with email', "$json.lead.email !== '' && $json.lead.message_id !== ''");
  step('Row', `
const { config, lead } = $input.first().json;
return [{ json: { config, lead, request: { service: 'sheets', method: 'POST', repeatable: true, body: { action: 'save_raw', lead, crm_system: config.crm } } } }];`);
  f.call('5 Add sheet row', 'http').when('First time seen', '$json.ok && $json.data.is_new');
  step('Contact', `return [{ json: { config: $('Row').first().json.config, lead: $('5 Add sheet row').first().json.data.lead, qualified: false } }];`);
  f.call('6 Find or create contact', 'crm');
  step('Contact saved', `
if ($input.first().json.crm_status !== 'saved') throw new Error($input.first().json.error);
const { config, lead } = $('Contact').first().json;
const c = $input.first().json;
return [{ json: { config, lead: { ...lead, ...c }, alert: { title: 'New lead', link: c.crm_link, lines: [escapeSlack(lead.name) + ' | ' + escapeSlack(lead.email), escapeSlack(lead.message)] } } }];`, ['messages']);
  f.call('7 Tell the team', 'alert');
  const email = (name, subject, text) => step(name, `
const { config, lead } = $('Contact saved').first().json;
const text = 'Hello ' + (firstName(lead.name) || 'there') + ',\\n\\n${text}\\n\\n' + config.business.name;
return [{ json: { from: config.email.from, to: lead.email, subject: '${subject}, ' + config.business.name, text, html: '<p>' + escapeHtml(text).replace(/\\n/g, '<br>') + '</p>' } }];`, ['messages']);
  email('Welcome text', 'Thank you for your request', 'We have received your request and will be in touch shortly.');
  f.email('8 Welcome email', '$json');
  f.doc.nodes.at(-1).onError = 'stopWorkflow';
  wait('9 Wait 2 days', config.migration_wait || { amount: 2, unit: 'days' });
  step('Ask CRM', `
const { config, lead } = $('Contact saved').first().json;
return [{ json: { config, request: CRM[config.crm].activity({ ...lead, qualified_at: lead.received_at }) } }];`, ['messages', 'crm']);
  f.call('10 Read contact', 'http');
  step('Contacted yet', `
const { config, lead } = $('Contact saved').first().json;
const r = $input.first().json;
if (!r.ok) throw new Error(r.error);
return [{ json: { contacted: CRM[config.crm].hasActivity(r.data, lead.received_at) } }];`, ['messages', 'crm']);
  f.when('11 Only if not contacted', '!$json.contacted');
  email('Follow up text', 'Are you still interested', 'We wanted to check whether you still need help with your project. Just reply to this email.');
  f.email('12 Follow up email', '$json');
  f.doc.nodes.at(-1).onError = 'stopWorkflow';
  step('Mark', `
const { config, lead } = $('Contact saved').first().json;
return [{ json: { config, request: { service: 'sheets', method: 'POST', repeatable: true, body: { action: 'update', lead, fields: { status: 'followed_up' } } } } }];`);
  f.call('13 Update sheet row', 'http');
  wait('14 Wait 1 day', config.migration_wait || { amount: 1, unit: 'days' });
  step('Reminder', `
const { config, lead } = $('Contact saved').first().json;
return [{ json: { config, alert: { title: 'Please call this lead', link: lead.crm_link, lines: [escapeSlack(lead.name) + ' | ' + escapeSlack(lead.phone || lead.email)] } } }];`, ['messages']);
  f.call('15 Remind the team', 'alert');
  f.link('1 New form entry', 'Received', 'Entry id', 'Settings', '2 Format name', '3 Format phone', '4 Only with email').wire('4 Only with email', 0, 'Row')
    .link('Row', '5 Add sheet row', 'First time seen').wire('First time seen', 0, 'Contact')
    .link('Contact', '6 Find or create contact', 'Contact saved', '7 Tell the team', 'Welcome text', '8 Welcome email', '9 Wait 2 days', 'Ask CRM', '10 Read contact', 'Contacted yet', '11 Only if not contacted')
    .wire('11 Only if not contacted', 0, 'Follow up text').link('Follow up text', '12 Follow up email', 'Mark', '13 Update sheet row', '14 Wait 1 day', 'Reminder', '15 Remind the team');
  return f.doc;
}

/** Adds the settings that are not part of a business profile. Dummy values unless env supplies them. */
export function completeConfig(profile, env = {}) {
  const config = structuredClone(profile);
  const base = (name, value) => (env[name] || value).replace(/\/$/, '');
  if (env.CRM) config.crm = env.CRM;
  config.services = {
    sheets: base('SHEETS_WEB_APP_URL', 'https://script.google.com/macros/s/YOUR_DEPLOYMENT_ID/exec'),
    hubspot: base('HUBSPOT_BASE_URL', 'https://api.hubapi.com'),
    dynamics: base('DYNAMICS_URL', 'https://YOUR_ORG.crm4.dynamics.com'),
    slack: base('SLACK_BASE_URL', 'https://slack.com'),
    whatsapp: base('WHATSAPP_BASE_URL', 'https://graph.facebook.com/v23.0'),
    anthropic: base('ANTHROPIC_BASE_URL_LEADFLOW', 'https://api.anthropic.com'),
  };
  config.slack_channel = env.SLACK_CHANNEL || '#leads';
  config.email = { from: env.MAIL_FROM || 'hello@example.com', ops: env.OPS_EMAIL || 'ops@example.com' };
  config.whatsapp.phone_number_id = env.WHATSAPP_PHONE_NUMBER_ID || '000000000000000';
  config.whatsapp.verify_token = env.WHATSAPP_VERIFY_TOKEN || '';
  config.whatsapp.enabled = config.whatsapp.enabled && Boolean(env.WHATSAPP_TOKEN);
  config.hubspot = { portal_id: env.HUBSPOT_PORTAL_ID || '0' };
  config.sheet_url = env.SHEET_URL || '';
  config.site_origin = env.SITE_ORIGIN || '*';
  config.schedules = { followup: env.FOLLOWUP_CRON || '0 * * * *', recovery: env.RECOVERY_CRON || '*/5 * * * *' };
  if (env.OWNERS_JSON) config.owners = JSON.parse(env.OWNERS_JSON);
  if (config.owners.length < 2) throw new Error('Configure at least two owners');
  if (!['hubspot', 'dynamics'].includes(config.crm)) throw new Error('CRM must be hubspot or dynamics');
  return config;
}

export function writeWorkflows(dir, config) {
  fs.mkdirSync(dir, { recursive: true });
  const flows = buildWorkflows(config);
  for (const flow of flows) {
    const file = flow.name.replace('LeadFlow: ', '').toLowerCase().replace(/[^a-z]+/g, '-') + '.json';
    fs.writeFileSync(`${dir}/${file}`, JSON.stringify(flow, null, 2) + '\n');
  }
  return flows;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const profile = JSON.parse(fs.readFileSync(at('../config/home-services.json'), 'utf8'));
  console.log(`${writeWorkflows(at('../workflows'), completeConfig(profile)).length} workflows written`);
  fs.writeFileSync(at('../migration/n8n-workflow.json'), JSON.stringify(buildMigration(completeConfig(profile)), null, 2) + '\n');
}

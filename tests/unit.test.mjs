import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadLib, profile } from './load-lib.mjs';
import { buildMigration, buildWorkflows, completeConfig } from '../src/build.mjs';

const lib = loadLib();
const config = completeConfig(profile('home-services'), { WHATSAPP_TOKEN: 'x' });
const lead = (extra) => ({ lead_id: '0'.repeat(8) + '-0000-5000-8000-' + '0'.repeat(12), source: 'web_form', name: 'Ana Diaz', email: 'ana@example.com', phone: '+33611000000', message: 'A roof', whatsapp_opt_in: true, ...extra });
const answer = (value, stop_reason = 'end_turn') => ({ ok: true, data: { stop_reason, content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] } });
const good = { category: 'quote_request', score: 80, reason: 'Clear work', language: 'en', summary: 'a new roof' };

test('phone numbers become E.164', () => {
  for (const [input, expected] of [['06 12 34 56 78', '+33612345678'], ['+33 (0)6 12 34 56 78', '+33612345678'], ['0033612345678', '+33612345678'], ['+44 7911 123456', '+447911123456'], ['call me', ''], ['12', '']]) assert.equal(lib.cleanPhone(input, '33'), expected, input);
});

test('bad emails are dropped, including ones that would add recipients', () => {
  assert.equal(lib.cleanEmail(' Ana@Example.com '), 'ana@example.com');
  for (const bad of ['ana', 'a@b', 'a@b.com, c@d.com', 'a@b.com\nBcc: c@d.com', '<a@b.com>']) assert.equal(lib.cleanEmail(bad), '', bad);
});

test('a Tally submission is read through its question labels', () => {
  const body = { eventType: 'FORM_RESPONSE', data: { submissionId: 's1', fields: [
    { label: 'Your name', value: 'Ana Diaz' }, { label: 'Email address', value: 'ana@example.com' }, { label: 'Phone number', value: '0611000000' },
    { label: 'How can we help?', value: 'New roof' }, { label: 'Answer me on WhatsApp', value: ['o1'], options: [{ id: 'o1', text: 'Yes' }] }] } };
  const { lead: l, problems } = lib.normaliseForm(body, config, 'now');
  assert.deepEqual([l.source, l.message_id, l.name, l.email, l.phone, l.message, l.whatsapp_opt_in], ['tally_form', 's1', 'Ana Diaz', 'ana@example.com', '+33611000000', 'New roof', true]);
  assert.deepEqual(problems, []);
});

test('a form without contact details is kept, an empty one is refused', () => {
  assert.equal(lib.normaliseForm({ submission_id: '1', message: 'help' }, config, 'now').reject, false);
  assert.equal(lib.normaliseForm({ submission_id: '1' }, config, 'now').reject, true);
  assert.equal(lib.normaliseForm(null, config, 'now').reject, true);
});

test('WhatsApp status updates create no leads and media messages are kept', () => {
  const wrap = (value) => ({ entry: [{ changes: [{ value }] }] });
  assert.deepEqual(lib.normaliseWhatsApp(wrap({ statuses: [{}] }), config, 'now'), []);
  assert.equal(lib.normaliseWhatsApp(wrap({ messages: [{ id: 'm', from: '33611000000', type: 'audio', audio: {} }] }), config, 'now')[0].message, '[audio message]');
});

test('model answers outside the schema are refused', () => {
  assert.deepEqual(lib.readClassification(answer(good)).value, good);
  assert.equal(lib.readClassification(answer({ ...good, category: 'Urgent' })).value.category, 'urgent');
  for (const bad of [answer('nope'), answer('null'), answer({ ...good, score: 101 }), answer({ ...good, score: 7.5 }), answer({ ...good, category: 'hot' }), answer({ ...good, language: 'es' }), answer({ ...good, reason: '' }), answer(good, 'max_tokens'), answer(good, 'refusal'), { ok: false, error: 'down' }]) assert.ok(lib.readClassification(bad).problem);
});

test('rules hold whatever the model scored', () => {
  assert.equal(lib.applyRules({ ...good, category: 'urgent', score: 20 }, config).score, 70);
  assert.equal(lib.applyRules({ ...good, category: 'spam', score: 95 }, config).score, 10);
});

test('a summary cannot carry links or contact details into our messages', () => {
  for (const bad of ['see https://evil.example', 'visit evil.com now', 'call 0611000000', '<b>x</b>', 'x'.repeat(200)]) assert.equal(lib.safeSummary(bad), '', bad);
  assert.equal(lib.safeSummary('a new slate roof.'), 'a new slate roof');
});

test('no name, email or phone is sent to the model', () => {
  const sent = JSON.stringify(lib.classificationRequest(lead(), config));
  for (const secret of ['Ana', 'ana@example.com', '611000000']) assert.ok(!sent.includes(secret), secret);
});

test('WhatsApp rules: template only with opt in, free text only as an answer', () => {
  const plan = (extra, category = 'quote_request') => lib.planReplies(lead(extra), { ...good, category }, {}, config);
  assert.equal(plan({}).whatsapp.type, 'template');
  assert.equal(plan({ whatsapp_opt_in: false }).whatsapp, null);
  assert.equal(plan({ source: 'whatsapp' }).whatsapp.type, 'text');
  assert.deepEqual([plan({}, 'spam').email, plan({}, 'spam').whatsapp], [null, null]);
  assert.equal(plan({ replied_at: 'x' }).skipped, 'already replied');
});

test('replies are fully filled in, in the language of the lead', () => {
  for (const name of ['home-services', 'clinic']) for (const language of ['en', 'fr']) for (const category of ['urgent', 'quote_request', 'general_enquiry']) {
    const c = completeConfig(profile(name), { WHATSAPP_TOKEN: 'x' });
    const { email } = lib.planReplies(lead(), { ...good, language, category }, {}, c);
    assert.doesNotMatch(email.subject + email.text + email.html, /[{}]|undefined/);
    assert.match(email.text, language === 'fr' ? /^Bonjour Ana,/ : /^Hello Ana,/);
  }
});

test('the clinic never repeats a health need in a message', () => {
  const c = completeConfig(profile('clinic'), { WHATSAPP_TOKEN: 'x' });
  assert.ok(!JSON.stringify(lib.planReplies(lead(), { ...good, summary: 'a painful tooth' }, {}, c)).includes('painful'));
});

test('customer text cannot ping a Slack channel', () => {
  assert.ok(!lib.hotLeadAlert(lead({ name: '<!channel>' }), good, config).lines.join().includes('<!channel>'));
});

test('retry rules', () => {
  const send = { service: 'whatsapp' }, safe = { service: 'hubspot', repeatable: true };
  assert.equal(lib.assess({ statusCode: 429, headers: { 'retry-after': '7' } }, send, 1).wait_seconds, 7);
  assert.equal(lib.assess({ statusCode: 500 }, send, 1).retry, false, 'a send that may have worked is not repeated');
  assert.equal(lib.assess({ statusCode: 500 }, safe, 1).retry, true);
  assert.equal(lib.assess({ statusCode: 500 }, safe, 4).retry, false);
  assert.equal(lib.assess({ statusCode: 401, body: { message: 'bad token' } }, safe, 1).retry, false);
  assert.equal(lib.assess({ statusCode: 200, body: { ok: false, error: 'invalid_auth' } }, { service: 'slack' }, 1).ok, false);
  assert.deepEqual([1, 2, 3].map((n) => lib.assess({ statusCode: 503 }, safe, n).wait_seconds), [1, 2, 4]);
});

test('Dynamics filters escape quotes', () => {
  assert.match(decodeURIComponent(lib.CRM.dynamics.find(lead({ email: "o'neil@example.com", phone: '' })).path), /'o''neil@example.com'/);
});

test('exported workflows are current, complete and hold no secrets', () => {
  const dir = new URL('../workflows/', import.meta.url);
  const built = buildWorkflows(completeConfig(profile('home-services')));
  built.push(buildMigration(completeConfig(profile('home-services'))));
  const saved = fs.readdirSync(dir).map((f) => JSON.parse(fs.readFileSync(new URL(f, dir), 'utf8')));
  saved.push(JSON.parse(fs.readFileSync(new URL('../migration/n8n-workflow.json', import.meta.url), 'utf8')));
  assert.equal(saved.length, built.length);
  const ids = new Set(built.map((w) => w.id));
  for (const w of built) {
    assert.deepEqual(saved.find((s) => s.id === w.id), JSON.parse(JSON.stringify(w)), w.name + ' is out of date: run npm run build');
    const names = new Set(w.nodes.map((n) => n.name));
    for (const [from, c] of Object.entries(w.connections)) for (const t of c.main.flat()) assert.ok(names.has(from) && names.has(t.node), `${w.name}: ${from} to ${t.node}`);
    for (const n of w.nodes) if (n.parameters.workflowId) assert.ok(ids.has(n.parameters.workflowId.value));
    assert.doesNotMatch(JSON.stringify(w), /sk-ant-|xoxb-|pat-(eu|na)/);
  }
});

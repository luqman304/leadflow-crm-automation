// What happens when each outside service breaks.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startSystem } from './harness.mjs';

let s;
before(async () => { s = await startSystem({ port: 5720, env: { RECOVERY_CRON: '*/3 * * * * *' } }); });
after(() => s?.stop());
beforeEach(() => s.reset());
const roof = (n) => ({ name: 'Ana Diaz', email: `ana${n}@example.com`, phone: '06110001' + String(n).padStart(2, '0'), message: 'I would like a quote for a new roof' });
const past = (hours) => new Date(Date.now() - hours * 3600e3).toISOString();

test('revoked CRM credential: alert, lead safe in the sheet, CRM filled once it works again', async () => {
  await s.faults({ hubspot: { status: 401 } });
  const started = Date.now();
  const { lead_id } = await s.form(roof(1));
  const lead = await s.done(lead_id);
  const x = await s.until((y) => y.slack.some((m) => /Problem/.test(m.text) && /HTTP 401/.test(m.text)) && y, 'the error alert');
  assert.ok(Date.now() - started < 300e3);
  assert.deepEqual([lead.crm_status, lead.email, Boolean(lead.replied_at)], ['failed', 'ana1@example.com', true]);
  assert.match(lead.last_error, /401/);
  assert.equal((await fetch(s.base + '/leadflow-health')).status, 503);
  const alerts = x.slack.length;
  await s.faults({});
  await s.edit(lead_id, { claimed_at: past(1) });
  const y = await s.until((z) => z.leads[0].crm_status === 'saved' && z.log.length === 2 && z, 'recovery');
  assert.deepEqual([y.hubspot.length, y.hubspot[0].properties.leadflow_category, y.mail.length, y.slack.length], [1, 'quote_request', 1, alerts]);
});

test('AI answer breaks the schema once: one retry fixes it', async () => {
  await s.faults({ ai_output: 'invalid_once' });
  const lead = await s.done((await s.form(roof(2))).lead_id);
  assert.deepEqual([lead.category, lead.review_flag, (await s.state()).ai.length], ['quote_request', '', 2]);
});

test('AI answer keeps breaking the schema: safe default, flagged, still answered', async () => {
  await s.faults({ ai_output: 'invalid' });
  const lead = await s.done((await s.form(roof(3))).lead_id);
  assert.deepEqual([lead.category, lead.review_flag, Boolean(lead.replied_at), (await s.state()).ai.length], ['general_enquiry', 'ai_fallback', true, 2]);
});

test('AI service down: retried with backoff, then safe default inside the minute', async () => {
  await s.faults({ anthropic: { status: 529 } });
  const lead = await s.done((await s.form(roof(4))).lead_id);
  const calls = (await s.state()).calls.filter((c) => c.service === 'anthropic');
  assert.equal(calls.length, 3);
  assert.ok(calls[2].at - calls[1].at > calls[1].at - calls[0].at, 'waits grow');
  assert.deepEqual([lead.review_flag, lead.reply_seconds < 60], ['ai_fallback', true]);
});

test('Slack down: the alert goes by email instead', async () => {
  await s.faults({ slack: { status: 500 } });
  const { lead_id } = await s.form(roof(5));
  await s.until((x) => x.mail.some((m) => /To: ops@/.test(m.raw)), 'the fallback email');
  assert.equal((await s.done(lead_id, 60)).status, 'qualified');
});

test('sheet down: the lead still reaches the CRM, the customer and the staff', async () => {
  await s.faults({ sheets: { status: 500 } });
  const r = await s.form(roof(6));
  assert.equal(r.status, 200);
  const x = await s.until((y) => y.hubspot.length === 1 && y.mail.length >= 1 && y.slack.some((m) => /could not be saved to the sheet[^]*new roof/.test(m.text)) && y, 'CRM, reply and alert', 60);
  assert.equal(x.hubspot[0].properties.email, 'ana6@example.com');
  // The sheet comes back while the lead is still being processed: its last save creates the missing row.
  await s.faults({});
  assert.equal((await s.done(r.lead_id, 60)).email, 'ana6@example.com');
});

test('a run that died half way is picked up again', async () => {
  const { lead_id } = await s.form(roof(7));
  await s.done(lead_id);
  await s.edit(lead_id, { status: 'received', category: '', replied_at: '', claimed_at: past(1) });
  const x = await s.until((y) => y.log.length === 2 && y, 'recovery');
  assert.deepEqual([x.leads.length, x.leads[0].status, x.hubspot.length], [1, 'qualified', 1]);
  await s.edit(lead_id, { status: 'received', attempts: 3, claimed_at: past(1) });
  await s.until((y) => y.leads[0].status === 'needs_attention' && y.slack.some((m) => /several tries/.test(m.text)), 'giving up out loud');
});

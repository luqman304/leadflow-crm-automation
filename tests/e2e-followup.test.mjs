// Reminders for qualified leads nobody has touched.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startSystem, sleep } from './harness.mjs';

let s;
before(async () => { s = await startSystem({ port: 5760, env: { FOLLOWUP_CRON: '*/3 * * * * *', MIGRATION_WAIT_SECONDS: '2' }, migration: true }); });
after(() => s?.stop());
const roof = (n) => ({ name: 'Ana Diaz', email: `ana${n}@example.com`, phone: '06110001' + String(n).padStart(2, '0'), message: 'I would like a quote for a new roof' });
const past = (hours) => new Date(Date.now() - hours * 3600e3).toISOString();

test('follow up: one reminder at 24 hours, one at 72, none once the owner acts', async () => {
  const { lead_id } = await s.form(roof(8));
  await s.done(lead_id);
  const reminders = (x) => x.slack.filter((m) => /eminder/.test(m.text)).length;
  await sleep(3500);
  assert.equal(reminders(await s.state()), 0);
  await s.edit(lead_id, { qualified_at: past(25) });
  await s.until((x) => reminders(x) === 1 && x.leads[0].reminder_1_at, 'first reminder');
  await sleep(3500);
  assert.equal(reminders(await s.state()), 1);
  await s.edit(lead_id, { qualified_at: past(73) });
  await s.until((x) => reminders(x) === 2 && x.leads[0].reminder_2_at, 'final reminder');
  await sleep(3500);
  assert.equal(reminders(await s.state()), 2);

  const second = (await s.form(roof(9))).lead_id;
  await s.done(second);
  const contact = (await s.state()).hubspot.find((c) => c.properties.email === 'ana9@example.com');
  await s.faults({ owner_note: contact.id });
  await s.edit(second, { qualified_at: past(25) });
  await s.until((x) => x.leads.find((l) => l.lead_id === second).status === 'contacted', 'activity seen');
  assert.equal(reminders(await s.state()), 2);
});

test('migration pack: the 15 step Zap behaves the same in n8n, waits shortened to 2 seconds', async () => {
  await s.reset();
  const entry = { submission_id: 'z1', name: "jean-marc d'arc", email: 'jm@example.com', phone: '06 44 00 00 01', message: 'Quote please' };
  assert.equal((await s.migrationForm(entry)).status, 200);
  await s.migrationForm({ submission_id: 'z2', name: 'No Email', phone: '0644000002', message: 'hi' });
  let x = await s.until((y) => y.slack.length === 2 && y, 'step 15');
  assert.deepEqual([x.leads.length, x.leads[0].name, x.leads[0].phone, x.leads[0].status], [1, "Jean-Marc D'Arc", '+33644000001', 'followed_up']);
  assert.deepEqual([x.hubspot.length, x.mail.length], [1, 2]);
  assert.match(x.slack[0].text, /New lead/);
  assert.match(x.slack[1].text, /Please call/);
  await s.migrationForm(entry);
  await sleep(1500);
  assert.equal((await s.state()).mail.length, 2, 'a repeated entry does nothing');

  await s.reset();
  await s.migrationForm({ ...entry, submission_id: 'z3' });
  const id = (await s.until((y) => y.mail.length === 1 && y, 'welcome')).hubspot[0].id;
  await s.faults({ owner_note: id });
  await sleep(6000);
  x = await s.state();
  assert.deepEqual([x.mail.length, x.slack.length], [1, 1], 'contacted leads get no follow up');
});

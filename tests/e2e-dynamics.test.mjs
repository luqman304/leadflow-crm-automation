// The clinic profile on Dynamics 365: a different business and CRM, by configuration only.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startSystem } from './harness.mjs';

const owners = [{ name: 'Reception Desk', dynamics_user_id: '11111111-1111-4111-8111-111111111111' }, { name: 'Patient Coordinator', dynamics_user_id: '22222222-2222-4222-8222-222222222222' }];
let s;
before(async () => { s = await startSystem({ port: 5740, profile: 'clinic', env: { OWNERS_JSON: JSON.stringify(owners), FOLLOWUP_CRON: '*/4 * * * * *' } }); });
after(() => s?.stop());
beforeEach(() => s.reset());

test('leads are created once, updated after, and assigned in turn', async () => {
  const a = (await s.form({ name: "Mia O'Neil", email: "mia.o'neil@example.com", message: 'Could I get a price for whitening?' })).lead_id;
  await s.done(a);
  const b = (await s.form({ name: 'Leo Blanc', phone: '0633000001', message: 'Bonjour, je voudrais un devis pour un implant' })).lead_id;
  await s.done(b);
  const c = (await s.form({ name: "Mia O'Neil", email: "mia.o'neil@example.com", phone: '0633000002', message: 'The price for two people please' })).lead_id;
  await s.done(c);
  const x = await s.state();
  assert.equal(x.dynamics.length, 2);
  const mia = x.dynamics.find((l) => l.lastname === "O'Neil"), leo = x.dynamics.find((l) => l.lastname === 'Blanc');
  assert.deepEqual([mia.leadid, mia['ownerid@odata.bind'], leo['ownerid@odata.bind']], [a, `/systemusers(${owners[0].dynamics_user_id})`, `/systemusers(${owners[1].dynamics_user_id})`]);
  assert.equal(mia.leadqualitycode, 1);
  assert.match(mia.subject, /^\[quote_request 75\/100\]/);
  assert.match(x.mail[0].raw, /Lumi=C3=A8re/);
  assert.ok(x.leads.every((l) => l.crm_system === 'dynamics' && l.crm_status === 'saved'));
});

test('a person already in Dynamics but not in the sheet is found, not duplicated', async () => {
  const first = (await s.form({ name: 'Zoe Roy', email: 'zoe@example.com', message: 'A price please' })).lead_id;
  await s.done(first);
  await s.edit(first, { email: 'other@example.com', crm_id: '' });
  await s.done((await s.form({ name: 'Zoe Roy', email: 'zoe@example.com', message: 'A price please, again' })).lead_id);
  assert.equal((await s.state()).dynamics.length, 1);
});

test('Dynamics refuses access: alert and safe lead', async () => {
  await s.faults({ dynamics: { status: 401 } });
  const lead = await s.done((await s.form({ name: 'Ian', email: 'ian@example.com', message: 'A price please' })).lead_id);
  assert.deepEqual([lead.crm_status, Boolean(lead.replied_at)], ['failed', true]);
  await s.until((x) => x.slack.some((m) => /Problem/.test(m.text) && /dynamics HTTP 401/.test(m.text)), 'the alert');
});

test('an activity on the Dynamics lead stops the reminders', async () => {
  const id = (await s.form({ name: 'Ada', email: 'ada@example.com', message: 'A price please' })).lead_id;
  await s.done(id);
  await s.activity({ id, at: new Date().toISOString() });
  await s.edit(id, { qualified_at: new Date(Date.now() - 25 * 3600e3).toISOString() });
  const x = await s.until((y) => y.leads[0].status === 'contacted' && y, 'activity seen');
  assert.ok(!x.slack.some((m) => /eminder/.test(m.text)));
});

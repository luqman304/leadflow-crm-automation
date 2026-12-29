// The 20 scripted enquiries of the acceptance test, HubSpot format.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { LIGHT, startSystem, sleep } from './harness.mjs';

const enquiries = JSON.parse(fs.readFileSync(new URL('./enquiries.json', import.meta.url), 'utf8'));
let s;
before(async () => { s = await startSystem({ port: 5700 }); });
after(() => s?.stop());

test('20 enquiries: none lost, none duplicated, all answered in time', async () => {
  const send = async (e) => ({ e, r: await s.form({ name: e.name, email: e.email, phone: e.phone, message: e.message, whatsapp_opt_in: e.whatsapp_opt_in }) });
  const sent = [];
  for (let i = 0; i < 19; i += 5) sent.push(...await Promise.all(enquiries.slice(i, Math.min(i + 5, 19)).map(send)));
  await s.until((x) => x.log.length === 19, '19 leads to finish', 60);
  await s.edit(sent[5].r.lead_id, { received_at: new Date(Date.now() - 3600e3).toISOString() });
  sent.push(await send(enquiries[19]));
  const x = await s.until((y) => y.log.length === 20 && y, 'the last lead');

  assert.equal(x.leads.length, 20);
  for (const { r } of sent) assert.ok(x.leads.some((l) => l.lead_id === r.lead_id && l.status !== 'received'));
  assert.equal(x.hubspot.length, 19, 'enquiry 20 comes from the person of enquiry 6');
  const emails = x.hubspot.map((c) => c.properties.email).filter(Boolean), phones = x.hubspot.map((c) => c.properties.phone).filter(Boolean);
  assert.equal(new Set(emails).size, emails.length);
  assert.equal(new Set(phones).size, phones.length);

  const spam = x.leads.filter((l) => l.status === 'spam'), real = x.leads.filter((l) => l.status !== 'spam');
  assert.ok(spam.every((l) => !l.replied_at && !l.owner));
  assert.ok(real.every((l) => l.owner && l.crm_status === 'saved' && !l.last_error));
  // Enquiry 4 left only a phone and did not agree to WhatsApp: we may not message them, so staff are told to call.
  const silent = real.filter((l) => !l.replied_at), answered = real.filter((l) => l.replied_at);
  assert.deepEqual(silent.map((l) => [l.name, l.review_flag]), [['Karim Benali', 'call_needed']]);
  assert.ok(x.slack.some((m) => /please call[^]*Karim/.test(m.text)));
  assert.deepEqual([...new Set(real.map((l) => l.owner))].sort(), ['Camille Durand', 'Sam Okafor']);
  const first = x.leads.find((l) => l.lead_id === sent[5].r.lead_id), again = x.leads.find((l) => l.lead_id === sent[19].r.lead_id);
  assert.deepEqual([again.duplicate_of, again.owner, again.crm_id], [first.lead_id, first.owner, first.crm_id]);
  assert.equal(x.slack.length, real.filter((l) => l.category === 'urgent' || l.score >= 70).length);
  const optedIn = sent.filter(({ e }) => e.whatsapp_opt_in && e.phone).map(({ e }) => '33' + e.phone.slice(1));
  assert.ok(x.whatsapp.every((m) => m.type === 'template' && optedIn.includes(m.to)));

  const times = answered.map((l) => l.reply_seconds).sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)];
  assert.ok(median < 60);
  if (!LIGHT) fs.writeFileSync(new URL('./results/pipeline.json', import.meta.url), JSON.stringify({
    measured_at: new Date().toISOString(), environment: 'local n8n against the sandbox, AI and vendor delays not included',
    enquiries: 20, leads_lost: 0, duplicate_contacts: 0, replies_sent: answered.length, call_needed_alerts: silent.length, median_reply_seconds: median, slowest_reply_seconds: times.at(-1) }, null, 2) + '\n');
});

test('the same submission twice, even at once, is one lead and one reply', async () => {
  await s.reset();
  const same = { submission_id: randomUUID(), name: 'Eve', email: 'eve@example.com', message: 'Quote for a roof please' };
  const [a, b] = await Promise.all([s.form(same), s.form(same)]);
  assert.equal(a.lead_id, b.lead_id);
  await s.done(a.lead_id); await s.form(same); await sleep(1500);
  const x = await s.state();
  assert.deepEqual([x.leads.length, x.mail.length, x.hubspot.length, x.log.length], [1, 1, 1, 1]);
});

test('bots and empty forms cost nothing', async () => {
  await s.reset();
  assert.equal((await s.form({ name: 'Bot', email: 'b@example.com', message: 'hi', website: 'http://x' })).status, 200);
  assert.equal((await s.form({ name: 'Empty' })).status, 400);
  await sleep(1500);
  const x = await s.state();
  assert.deepEqual([x.leads.length, x.leads[0].status, x.ai.length, x.mail.length, x.hubspot.length], [1, 'spam', 0, 0, 0]);
});

test('WhatsApp: a conversation is one lead, answered once with free text', async () => {
  await s.reset();
  assert.equal((await s.whatsapp('33622000001', 'Hello, are you open on Saturday?', { id: 'wamid.1' })).status, 200);
  await s.until((x) => x.log.length === 1, 'first message');
  await s.whatsapp('33622000001', 'Hello, are you open on Saturday?', { id: 'wamid.1' });
  await s.whatsapp('33622000001', 'Also there is a leak in the roof right now', { id: 'wamid.2' });
  const x = await s.until((y) => y.log.length === 2 && y, 'second message');
  assert.equal(x.leads.length, 1);
  assert.deepEqual([x.leads[0].source, x.leads[0].category, x.hubspot.length], ['whatsapp', 'urgent', 1]);
  assert.match(x.leads[0].message, /Saturday[^]*leak/);
  assert.deepEqual(x.whatsapp.map((m) => m.type), ['text']);
  assert.equal(x.slack.length, 1, 'the alert fires when the conversation becomes urgent');
});

test('WhatsApp: forged messages and wrong tokens are refused', async () => {
  await s.reset();
  assert.equal((await s.whatsapp('33622000002', 'hi', { secret: 'wrong' })).status, 401);
  const verify = (token) => fetch(`${s.base}/leadflow-whatsapp?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=777`);
  assert.equal(await (await verify('verify-me')).text(), '777');
  assert.equal((await verify('nope')).status, 403);
  assert.equal((await s.state()).leads.length, 0);
});

// The public sample site, as a visitor uses it. SITE points it at a running server; otherwise it starts one.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

let site = process.env.SITE, child;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
before(async () => {
  if (!site) {
    site = 'http://127.0.0.1:5790';
    child = spawn(process.execPath, [fileURLToPath(new URL('../live/server.mjs', import.meta.url))], { env: { ...process.env, PORT: '5790', ANTHROPIC_API_KEY: '' }, stdio: 'inherit' });
  }
  for (let i = 0; i < 100; i++) { try { await fetch(site + '/healthz'); return; } catch { await sleep(100); } }
});
after(() => child?.kill());

const ask = async (path, body) => { const r = await fetch(site + '/api/' + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}); return { code: r.status, ...(await r.json()) }; };
const settle = async (s) => { for (let i = 0; s.busy && i < 200; i++) { await sleep(150); s = await ask('visit/' + s.visit); } return s; };
const leak = { name: 'Tom Baker', email: 'tom@example.com', phone: '0611000001', whatsapp_opt_in: true, message: 'Water is pouring in after the storm' };

test('one visit: answered, CRM cut off and restored, reminded a day later', async () => {
  let s = await settle(await ask('lead/', { lead: leak }));
  assert.deepEqual([s.leads[0].category, s.leads[0].crm, s.leads[0].owner, s.contacts.length, s.slack.length], ['urgent', 'saved', 'Camille Durand', 1, 1]);
  assert.match(s.mail[0].text, /^Hello Tom,[^]*urgent/);
  assert.equal(s.whatsapp[0].to, '33611000001');
  await ask('crm/' + s.visit, { down: true });
  s = await settle(await ask('lead/' + s.visit, { lead: { name: 'Zoé Petit', email: 'zoe@example.com', message: 'Bonjour, je voudrais un devis pour une toiture' } }));
  assert.deepEqual([s.leads[0].crm, s.leads.length, s.contacts.length], ['failed', 2, 1]);
  assert.match(s.mail[0].text, /^Bonjour Zoé,/);
  assert.ok(s.steps.some((x) => x.failed) && s.slack.some((m) => /Problem/.test(m.text)));
  s = await settle(await ask('crm/' + s.visit, { down: false }));
  assert.deepEqual([s.leads[0].crm, s.contacts.length, s.mail.length], ['saved', 2, 2]);
  s = await settle(await ask('day/' + s.visit, {}));
  assert.equal(s.slack.filter((m) => /^\*Reminder/.test(m.text)).length, 2);
});

test('visitors never see each other, even with the same email', async () => {
  const [a, b] = await Promise.all([ask('lead/', { lead: leak }), ask('lead/', { lead: { ...leak, message: 'Second person: a quote please' } })]);
  assert.notEqual(a.visit, b.visit);
  const x = await settle(b);
  assert.deepEqual([x.leads.length, x.leads[0].category], [1, 'quote_request']);
});

test('bad requests are refused without harm', async () => {
  assert.equal((await ask('visit/unknown')).code, 404);
  assert.equal((await ask('crm/unknown', { down: true })).code, 404);
  assert.equal((await ask('constructor/', {})).code, 404);
  assert.equal((await ask('lead/', { lead: { name: 'x' } })).code, 400);
  assert.equal((await ask('lead/', { lead: { ...leak, message: 'x'.repeat(20000) } })).code, 400);
  assert.equal((await fetch(site + '/api/lead/', { method: 'POST', body: 'x' })).status, 415);
  assert.equal((await fetch(site + '/../package.json')).status, 404);
});

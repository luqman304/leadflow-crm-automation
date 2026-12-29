// Starts the sandbox and a throwaway n8n with the provisioned workflows, for the end to end tests.
import { spawn, execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { provision } from '../scripts/provision.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const LIGHT = process.env.ENGINE === 'live';

export const SANDBOX_ENV = (port, smtp) => ({
  SHEETS_WEB_APP_URL: `http://127.0.0.1:${port}/sheets`, SHEETS_API_KEY: 'sandbox-sheets-key',
  HUBSPOT_BASE_URL: `http://127.0.0.1:${port}/hubspot`, HUBSPOT_TOKEN: 'sandbox-hubspot', HUBSPOT_PORTAL_ID: '1',
  DYNAMICS_URL: `http://127.0.0.1:${port}/dynamics`, DYNAMICS_TOKEN_URL: `http://127.0.0.1:${port}/dynamics-token`, DYNAMICS_CLIENT_ID: 'app', DYNAMICS_CLIENT_SECRET: 'sandbox-dynamics',
  SLACK_BASE_URL: `http://127.0.0.1:${port}/slack`, SLACK_BOT_TOKEN: 'sandbox-slack',
  WHATSAPP_BASE_URL: `http://127.0.0.1:${port}/whatsapp`, WHATSAPP_TOKEN: 'sandbox-whatsapp', WHATSAPP_PHONE_NUMBER_ID: '42', WHATSAPP_VERIFY_TOKEN: 'verify-me', WHATSAPP_APP_SECRET: 'app-secret',
  ANTHROPIC_BASE_URL_LEADFLOW: `http://127.0.0.1:${port}/anthropic`, ANTHROPIC_API_KEY: 'sandbox-anthropic',
  SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp), SMTP_SECURE: 'false', SMTP_DISABLE_STARTTLS: 'true', SMTP_USER: 'u', SMTP_PASSWORD: 'p',
  MAIL_FROM: 'hello@toit-pierre.example', OPS_EMAIL: 'ops@toit-pierre.example',
});

export async function startSystem({ port, profile = 'home-services', env: extra = {}, migration = false }) {
  const bin = process.env.N8N_BIN;
  if (!LIGHT && !bin) throw new Error('Set N8N_BIN to an n8n 2.x executable, or ENGINE=live to test the small runner');
  const work = fs.mkdtempSync(path.join(process.env.LEADFLOW_TMP || (await import('node:os')).tmpdir(), 'leadflow-'));
  const env = { ...SANDBOX_ENV(port + 1, port + 2), N8N_PUBLIC_URL: `http://127.0.0.1:${port}`, ...extra };
  const children = [];
  const run = (cmd, args, vars, log) => {
    const child = spawn(cmd, args, { env: { ...process.env, ...vars }, stdio: ['ignore', fs.openSync(path.join(work, log), 'w'), fs.openSync(path.join(work, log + '.err'), 'w')] });
    children.push(child);
    return child;
  };
  run(process.execPath, [path.join(root, 'sandbox/server.mjs')], { SANDBOX_PORT: String(port + 1), SANDBOX_SMTP_PORT: String(port + 2) }, 'sandbox.log');
  provision({ profile, env, out: work, migration });
  const n8nEnv = {
    N8N_USER_FOLDER: work, N8N_PORT: String(port), N8N_LISTEN_ADDRESS: '127.0.0.1', N8N_RUNNERS_BROKER_PORT: String(port + 3),
    N8N_ENCRYPTION_KEY: 'test-only-key', N8N_DIAGNOSTICS_ENABLED: 'false', N8N_VERSION_NOTIFICATIONS_ENABLED: 'false', N8N_TEMPLATES_ENABLED: 'false',
    N8N_LOG_LEVEL: 'warn', GENERIC_TIMEZONE: 'Europe/Paris', WEBHOOK_URL: `http://127.0.0.1:${port}/`,
  };
  const cli = (...args) => execFileSync(bin, args, { env: { ...process.env, ...n8nEnv }, stdio: 'pipe' });
  if (LIGHT) run(process.execPath, [path.join(root, 'live/runner.mjs'), work], { PORT: String(port) }, 'runner.log');
  else {
    cli('import:credentials', '--input=' + path.join(work, 'credentials.json'));
    cli('import:workflow', '--separate', '--input=' + path.join(work, 'workflows'));
    for (const id of fs.readFileSync(path.join(work, 'workflow-ids.txt'), 'utf8').trim().split('\n')) cli('publish:workflow', '--id=' + id);
    run(bin, ['start'], n8nEnv, 'n8n.log');
  }
  const base = `http://127.0.0.1:${port}/webhook`, box = `http://127.0.0.1:${port + 1}`;
  const ready = async () => {
    for (let i = 0; i < 120; i++) {
      try { if ((await fetch(base + '/leadflow-health')).status === 200) return; } catch { /* not up yet */ }
      await sleep(500);
    }
    throw new Error('the workflows did not become healthy, see ' + work);
  };
  await ready();
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const system = {
    work, base, box,
    state: async () => (await fetch(box + '/__state')).json(),
    reset: () => post(box + '/__reset', {}),
    faults: (f) => post(box + '/__faults', f),
    edit: (lead_id, fields) => post(box + '/__edit', { lead_id, fields }),
    activity: (a) => post(box + '/__activity', a),
    async form(fields) {
      const r = await post(base + '/leadflow-form', { submission_id: randomUUID(), sample_data: true, ...fields });
      return { status: r.status, ...(await r.json()) };
    },
    migrationForm: (fields) => post(base + '/migration-form', fields),
    whatsapp(from, text, { id = 'wamid.' + randomUUID(), secret = 'app-secret', name = 'Test Person' } = {}) {
      const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '1', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', contacts: [{ wa_id: from, profile: { name } }], messages: [{ from, id, timestamp: '1', type: 'text', text: { body: text } }] } }] }] });
      return fetch(base + '/leadflow-whatsapp', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex') }, body });
    },
    async until(check, what, seconds = 40) {
      const end = Date.now() + seconds * 1000;
      for (;;) {
        const s = await system.state();
        const v = check(s);
        if (v) return v === true ? s : v;
        if (Date.now() > end) throw new Error('Timed out waiting for: ' + what + '\n' + JSON.stringify({ leads: s.leads, slack: s.slack, log: s.log }, null, 1).slice(0, 3000));
        await sleep(200);
      }
    },
    done: (id, seconds) => system.until((s) => s.log.some((l) => l.lead_id === id) && s.leads.find((l) => l.lead_id === id), 'lead ' + id + ' to finish', seconds),
    stop() { for (const c of children) c.kill('SIGTERM'); },
  };
  return system;
}

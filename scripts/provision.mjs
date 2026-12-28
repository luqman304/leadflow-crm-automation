// Turns a business profile plus a .env file into everything n8n needs, in build/ (git ignored).
//   node scripts/provision.mjs [--profile home-services] [--env .env] [--out build]
// build/credentials.json holds secrets in clear text: scripts/deploy.sh deletes it after the import.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CREDENTIALS, buildMigration, completeConfig, writeWorkflows } from '../src/build.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

export function readEnv(file) {
  if (!fs.existsSync(file)) return {};
  return Object.fromEntries(fs.readFileSync(file, 'utf8').split('\n')
    .map((l) => /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(l)).filter(Boolean)
    .map(([, k, v]) => [k, v.replace(/^(['"])(.*)\1$/, '$2')]).filter(([, v]) => v !== ''));
}

export function missingSettings(config, env) {
  const need = ['SHEETS_WEB_APP_URL', 'SHEETS_API_KEY', 'ANTHROPIC_API_KEY', 'SLACK_BOT_TOKEN', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASSWORD', 'MAIL_FROM', 'OPS_EMAIL'];
  need.push(...(config.crm === 'hubspot' ? ['HUBSPOT_TOKEN', 'HUBSPOT_PORTAL_ID'] : ['DYNAMICS_URL', 'DYNAMICS_TENANT_ID', 'DYNAMICS_CLIENT_ID', 'DYNAMICS_CLIENT_SECRET']));
  if (env.WHATSAPP_TOKEN) need.push('WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_APP_SECRET');
  return need.filter((k) => !env[k]);
}

export function credentials(env) {
  const unset = 'not-configured';
  const bearer = (token) => ({ name: 'Authorization', value: 'Bearer ' + (token || unset) });
  const data = {
    sheets: { name: 'key', value: env.SHEETS_API_KEY || unset },
    hubspot: bearer(env.HUBSPOT_TOKEN),
    slack: bearer(env.SLACK_BOT_TOKEN),
    whatsapp: bearer(env.WHATSAPP_TOKEN),
    anthropic: { name: 'x-api-key', value: env.ANTHROPIC_API_KEY || unset },
    dynamics: {
      grantType: 'clientCredentials', clientId: env.DYNAMICS_CLIENT_ID || unset, clientSecret: env.DYNAMICS_CLIENT_SECRET || unset,
      accessTokenUrl: env.DYNAMICS_TOKEN_URL || `https://login.microsoftonline.com/${env.DYNAMICS_TENANT_ID || 'common'}/oauth2/v2.0/token`,
      scope: `${(env.DYNAMICS_URL || 'https://YOUR_ORG.crm4.dynamics.com').replace(/\/$/, '')}/.default`, authentication: 'body',
    },
    smtp: {
      user: env.SMTP_USER || '', password: env.SMTP_PASSWORD || '', host: env.SMTP_HOST || 'localhost', port: Number(env.SMTP_PORT || 465),
      secure: (env.SMTP_SECURE || 'true') === 'true', disableStartTls: env.SMTP_DISABLE_STARTTLS === 'true',
    },
    whatsappSecret: { hmacSecret: env.WHATSAPP_APP_SECRET || unset },
  };
  return Object.entries(data).map(([key, value]) => ({ id: CREDENTIALS[key].id, name: CREDENTIALS[key].name, type: CREDENTIALS[key].type, data: value }));
}

export function provision({ profile, env, out, migration = false }) {
  const config = completeConfig(JSON.parse(fs.readFileSync(path.join(root, 'config', profile + '.json'), 'utf8')), env);
  fs.rmSync(path.join(out, 'workflows'), { recursive: true, force: true });
  const flows = writeWorkflows(path.join(out, 'workflows'), config);
  if (migration) {
    if (env.MIGRATION_WAIT_SECONDS) config.migration_wait = { amount: Number(env.MIGRATION_WAIT_SECONDS), unit: 'seconds' };
    flows.push(buildMigration(config));
    fs.writeFileSync(path.join(out, 'workflows', 'migration.json'), JSON.stringify(flows.at(-1), null, 2));
  }
  fs.writeFileSync(path.join(out, 'credentials.json'), JSON.stringify(credentials(env)), { mode: 0o600 });
  fs.writeFileSync(path.join(out, 'workflow-ids.txt'), flows.map((f) => f.id).join('\n') + '\n');
  fs.mkdirSync(path.join(out, 'site'), { recursive: true });
  fs.copyFileSync(path.join(root, 'site/index.html'), path.join(out, 'site/index.html'));
  // Only public values: this file is sent to every visitor.
  const site = { ...config.site, business: config.business.name, phone: config.business.phone, sample_data: config.sample_data, endpoint: (env.N8N_PUBLIC_URL || 'http://localhost:5678').replace(/\/$/, '') + '/webhook/leadflow-form' };
  fs.writeFileSync(path.join(out, 'site/config.js'), 'window.LEADFLOW = ' + JSON.stringify(site, null, 2).replace(/</g, '\\u003c') + ';\n');
  return { config, flows };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback; };
  const env = readEnv(path.resolve(arg('env', path.join(root, '.env'))));
  const { config, flows } = provision({ profile: arg('profile', env.PROFILE || 'home-services'), env, out: path.resolve(arg('out', path.join(root, 'build'))), migration: process.argv.includes('--with-migration') });
  const missing = missingSettings(config, env);
  console.log(`${config.business.name}: ${flows.length} workflows, CRM ${config.crm}`);
  if (missing.length) { console.error('Not set yet: ' + missing.join(', ')); if (!process.argv.includes('--allow-missing')) process.exit(1); }
}

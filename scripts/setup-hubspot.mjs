// Creates the LeadFlow contact properties in HubSpot. Safe to run again. Needs HUBSPOT_TOKEN in .env.
import { fileURLToPath } from 'node:url';
import { readEnv } from './provision.mjs';

const env = readEnv(fileURLToPath(new URL('../.env', import.meta.url)));
if (!env.HUBSPOT_TOKEN) { console.error('Set HUBSPOT_TOKEN in .env first.'); process.exit(1); }
const base = (env.HUBSPOT_BASE_URL || 'https://api.hubapi.com') + '/crm/v3';
const call = async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: { authorization: 'Bearer ' + env.HUBSPOT_TOKEN, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  if (!r.ok && r.status !== 409) throw new Error(`${path}: HTTP ${r.status} ${await r.text()}`);
  return { exists: r.status === 409, data: await r.json() };
};
await call('POST', '/properties/contacts/groups', { name: 'leadflow', label: 'LeadFlow' });
for (const [name, label, type, fieldType] of [['source', 'Source', 'string', 'text'], ['message', 'Message', 'string', 'textarea'], ['status', 'Status', 'string', 'text'],
  ['category', 'Category', 'string', 'text'], ['score', 'Score', 'number', 'number'], ['reason', 'Reason', 'string', 'textarea'], ['owner', 'Assigned to', 'string', 'text']]) {
  const { exists } = await call('POST', '/properties/contacts', { name: 'leadflow_' + name, label: 'Lead ' + label.toLowerCase(), type, fieldType, groupName: 'leadflow' });
  console.log(`leadflow_${name}: ${exists ? 'already there' : 'created'}`);
}
const { data } = await call('GET', '/owners?limit=100');
console.log('Owner ids for the owners list in config/:');
for (const o of data.results) console.log(`  ${o.id}  ${o.firstName ?? ''} ${o.lastName ?? ''}`);

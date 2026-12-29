// Local stand-in for the outside services, used by the tests and by the public sample site. Never part of a client deployment.
// The ledger runs the real apps-script/Code.gs. The AI stub is keyword matching: it proves the
// plumbing, and says nothing about how well the real model classifies.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const SHEETS_KEY = 'sandbox-sheets-key';
const appsScript = new vm.Script(fs.readFileSync(new URL('../apps-script/Code.gs', import.meta.url), 'utf8'));

const fresh = () => ({ hubspot: [], dynamics: [], activities: [], slack: [], whatsapp: [], mail: [], ai: [], calls: [], faults: {} });

// ---- The Apps Script runtime, just enough of it for Code.gs ----
function makeLedger() {
  const sheets = {};
  const props = {};
  const strip = (v) => (typeof v === 'string' && v.startsWith("'") ? v.slice(1) : v);
  const makeSheet = () => {
    const cells = [];
    const range = (row, col, rows = 1, cols = 1) => ({
      setValues(values) {
        if (values.length !== rows || values.some((r) => r.length !== cols)) throw new Error('range size mismatch');
        values.forEach((r, i) => { const t = (cells[row - 1 + i] ||= []); r.forEach((v, j) => { t[col - 1 + j] = strip(v); }); });
        return this;
      },
      setValue(v) { (cells[row - 1] ||= [])[col - 1] = strip(v); return this; },
      setFontWeight() { return this; },
    });
    return {
      getRange: range, setFrozenRows() {}, getLastRow: () => cells.length,
      getDataRange: () => ({ getValues: () => { const w = Math.max(...cells.map((r) => r.length)); return cells.map((r) => Array.from({ length: w }, (_, i) => r[i] ?? '')); } }),
    };
  };
  const book = { getId: () => 'sandbox', getSheetByName: (n) => sheets[n] || null, insertSheet: (n) => (sheets[n] = makeSheet()) };
  const context = vm.createContext({
    SpreadsheetApp: { getActiveSpreadsheet: () => book, openById: () => book, flush() {} },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] ?? null, setProperty: (k, v) => { props[k] = v; } }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (t) => ({ text: t, setMimeType() { return this; } }) },
    Utilities: { getUuid: randomUUID }, console: { log() {} }, Date, JSON,
  });
  appsScript.runInContext(context);
  props.API_KEY = SHEETS_KEY;
  context.setup();
  const table = (name) => { const [h, ...rows] = sheets[name].getDataRange().getValues(); return rows.map((r) => Object.fromEntries(h.map((k, i) => [k, r[i]]))); };
  const edit = (id, fields) => { const rows = table('Leads'); const i = rows.findIndex((r) => r.lead_id === id); const h = sheets.Leads.getDataRange().getValues()[0]; for (const [k, v] of Object.entries(fields)) sheets.Leads.getRange(i + 2, h.indexOf(k) + 1).setValue(v); };
  return { post: (key, body) => context.doPost({ parameter: { key }, postData: { contents: body } }).text, table, edit };
}
// ---- Keyword stub in place of the model ----
function stubClassify(prompt) {
  const text = prompt.toLowerCase();
  const has = (...w) => w.some((x) => text.includes(x));
  const language = /\b(bonjour|je|nous|votre|une|pour)\b/.test(text) ? 'fr' : 'en';
  let category = 'general_enquiry', score = 35;
  if (has('seo', 'crypto', 'backlink', 'guaranteed ranking', 'référencement')) { category = 'spam'; score = 5; }
  else if (has('leak', 'storm', 'falling', 'fuite', 'tempête', 'pouring', 'infiltr')) { category = 'urgent'; score = 60; }
  else if (has('quote', 'devis', 'estimate', 'price', 'prix', 'cost')) { category = 'quote_request'; score = 75; }
  return { category, score, reason: 'Keyword match', language, summary: language === 'fr' ? 'des travaux sur votre maison' : 'work on your home' };
}

const json = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(body === null ? '' : JSON.stringify(body)); };
const odata = (filter, row) => filter.split(' or ').some((t) => { const m = /^(\w+) eq '(.*)'$/.exec(t.trim()); return m && row[m[1]] === m[2].replace(/''/g, "'"); });

/** Starts one private set of services on local ports (0 picks free ones). */
export async function startSandbox({ port = 0, smtpPort = 0 } = {}) {
  let state = fresh(), ledger = makeLedger();
  const redirects = new Map();
  const view = () => ({ ...state, leads: ledger.table('Leads'), log: ledger.table('Log') });

  const services = {
    sheets(req, res, url, body) {
      // Apps Script answers a POST with a redirect to the result, so clients must follow it.
      const id = randomUUID();
      redirects.set(id, ledger.post(url.searchParams.get('key'), body));
      res.writeHead(302, { location: `http://${req.headers.host}/sheets-result?id=${id}` }); res.end();
    },
    hubspot(req, res, url, body) {
      if (req.headers.authorization !== 'Bearer sandbox-hubspot') return json(res, 401, { status: 'error', message: 'Authentication credentials not found', category: 'INVALID_AUTHENTICATION' });
      const path = url.pathname.replace('/hubspot', '');
      const data = body ? JSON.parse(body) : {};
      if (path.endsWith('/search')) {
        const match = (c) => (f) => f.propertyName === 'hs_object_id' ? c.id === f.value
          : f.propertyName === 'hs_searchable_calculated_phone_number' ? String(c.properties.phone || '').replace(/\D/g, '').endsWith(f.value)
            : c.properties[f.propertyName] === f.value;
        const noted = state.hubspot.find((c) => c.id === state.faults.owner_note);
        if (noted) noted.properties.notes_last_updated = new Date().toISOString();
        const found = (data.filterGroups || []).length ? state.hubspot.filter((c) => data.filterGroups.some((g) => g.filters.every(match(c)))) : state.hubspot;
        return json(res, 200, { total: found.length, results: found.slice(0, data.limit) });
      }
      if (req.method === 'POST') {
        const same = data.properties.email && state.hubspot.find((c) => c.properties.email === data.properties.email);
        if (same) return json(res, 409, { status: 'error', message: `Contact already exists. Existing ID: ${same.id}`, category: 'CONFLICT' });
        const contact = { id: String(1000 + state.hubspot.length), properties: data.properties };
        state.hubspot.push(contact);
        return json(res, 201, contact);
      }
      const contact = state.hubspot.find((c) => path.endsWith('/' + c.id));
      if (!contact) return json(res, 404, { status: 'error', message: 'resource not found' });
      Object.assign(contact.properties, data.properties);
      json(res, 200, contact);
    },
    'dynamics-token'(req, res, url, body) {
      const p = new URLSearchParams(body);
      const basic = Buffer.from(String(req.headers.authorization || '').replace('Basic ', ''), 'base64').toString();
      if (p.get('client_secret') !== 'sandbox-dynamics' && !basic.endsWith(':sandbox-dynamics')) return json(res, 401, { error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret provided.' });
      json(res, 200, { token_type: 'Bearer', expires_in: 3599, access_token: 'sandbox-dynamics-token' });
    },
    dynamics(req, res, url, body) {
      if (req.headers.authorization !== 'Bearer sandbox-dynamics-token') return json(res, 401, null);
      const path = url.pathname.replace('/dynamics', '');
      if (path.endsWith('/WhoAmI')) return json(res, 200, { UserId: randomUUID() });
      if (path.endsWith('/leads') && req.method === 'GET') return json(res, 200, { value: state.dynamics.filter((l) => odata(url.searchParams.get('$filter'), l)).slice(0, 1).map((l) => ({ leadid: l.leadid })) });
      if (path.endsWith('/activitypointers')) { const [, id, since] = /_value eq (\S+) and createdon gt (\S+)/.exec(url.searchParams.get('$filter')); return json(res, 200, { value: state.activities.filter((a) => a.id === id && a.at > since) }); }
      const id = /\/leads\(([0-9a-f-]{36})\)$/.exec(path)?.[1];
      if (!id || req.method !== 'PATCH') return json(res, 400, { error: { message: 'Bad request' } });
      let lead = state.dynamics.find((l) => l.leadid === id);
      if (!lead) state.dynamics.push(lead = { leadid: id });
      Object.assign(lead, JSON.parse(body));
      res.writeHead(204); res.end();
    },
    slack(req, res, url, body) {
      if (req.headers.authorization !== 'Bearer sandbox-slack') return json(res, 200, { ok: false, error: 'invalid_auth' });
      state.slack.push({ at: Date.now(), ...JSON.parse(body) });
      json(res, 200, { ok: true, ts: String(Date.now() / 1000) });
    },
    whatsapp(req, res, url, body) {
      if (req.headers.authorization !== 'Bearer sandbox-whatsapp') return json(res, 401, { error: { message: 'Invalid OAuth access token', code: 190 } });
      state.whatsapp.push({ at: Date.now(), ...JSON.parse(body) });
      json(res, 200, { messaging_product: 'whatsapp', messages: [{ id: 'wamid.' + randomUUID() }] });
    },
    anthropic(req, res, url, body) {
      if (req.headers['x-api-key'] !== 'sandbox-anthropic') return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
      const request = JSON.parse(body);
      state.ai.push(request);
      const mode = state.faults.ai_output;
      if (mode === 'invalid_once') delete state.faults.ai_output;
      const text = mode ? '{"category":"definitely_a_lead","score":900}' : JSON.stringify(stubClassify(request.messages[0].content));
      json(res, 200, { model: request.model, stop_reason: 'end_turn', content: [{ type: 'text', text }], usage: { input_tokens: 500, output_tokens: 60 } });
    },
  };

  const web = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      const url = new URL(req.url, 'http://x');
      const name = url.pathname.split('/')[1];
      try {
        if (name === 'sheets-result') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(redirects.get(url.searchParams.get('id'))); }
        if (name === '__state') return json(res, 200, view());
        if (name === '__reset') { state = fresh(); ledger = makeLedger(); return json(res, 200, {}); }
        if (name === '__faults') { state.faults = JSON.parse(body); return json(res, 200, {}); }
        if (name === '__edit') { const { lead_id, fields } = JSON.parse(body); ledger.edit(lead_id, fields); return json(res, 200, {}); }
        if (name === '__activity') { state.activities.push(JSON.parse(body)); return json(res, 200, {}); }
        if (!services[name]) return json(res, 404, { error: 'no such service' });
        state.calls.push({ at: Date.now(), service: name, method: req.method, path: url.pathname });
        const fault = state.faults[name];
        if (fault && (fault.times === undefined || fault.times-- > 0)) { const message = fault.message || 'Injected fault'; return json(res, fault.status, { message, error: { message } }); }
        services[name](req, res, url, body);
      } catch (e) { json(res, 500, { error: String(e) }); }
    });
  });

  const mail = net.createServer((socket) => {
    let inData = false, buffer = '';
    socket.on('error', () => {});
    if (state.faults.mail) { socket.end('421 Service not available\r\n'); return; }
    socket.write('220 sandbox ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          state.mail.push({ at: Date.now(), raw: buffer.slice(0, end) });
          buffer = buffer.slice(end + 5); inData = false; socket.write('250 OK\r\n'); continue;
        }
        const eol = buffer.indexOf('\r\n');
        if (eol < 0) return;
        const line = buffer.slice(0, eol); buffer = buffer.slice(eol + 2);
        if (/^EHLO/i.test(line)) socket.write('250-sandbox\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (/^AUTH PLAIN/i.test(line)) socket.write('235 OK\r\n');
        else if (/^DATA/i.test(line)) { inData = true; socket.write('354 go\r\n'); }
        else if (/^QUIT/i.test(line)) { socket.end('221 bye\r\n'); return; }
        else socket.write('250 OK\r\n');
      }
    });
  });

  const listen = (server, wanted) => new Promise((resolve, reject) => server.once('error', reject).listen(wanted, '127.0.0.1', () => resolve(server.address().port)));
  const ports = { port: await listen(web, port), smtpPort: await listen(mail, smtpPort) };
  return { ...ports, view, edit: (id, fields) => ledger.edit(id, fields), setFaults: (f) => { state.faults = f; }, stop() { web.close(); web.closeAllConnections(); mail.close(); } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { port } = await startSandbox({ port: Number(process.env.SANDBOX_PORT || 8790), smtpPort: Number(process.env.SANDBOX_SMTP_PORT || 8791) });
  console.log('sandbox on ' + port);
}

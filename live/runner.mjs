// Runs the workflow files of this repository without n8n, for hosts too small for it (n8n needs about 640 MB here).
// It covers only the step types these workflows use and refuses anything else. The end to end tests run against
// both engines: `npm run test:e2e` on n8n, `npm run test:live` on this one.
import { createHash, createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { send } from './mail.mjs';

const AsyncFunction = (async () => {}).constructor;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const compiled = new Map();
const compile = (Kind, args, body) => {
  if (!compiled.has(body)) compiled.set(body, new Kind(...args, body));
  return compiled.get(body);
};
const UNITS = { seconds: 1e3, minutes: 60e3, hours: 3600e3, days: 86400e3 };

/** Five or six cron fields, with *, lists, ranges and steps. */
export function cronMatches(expression, date) {
  const fields = expression.trim().split(/\s+/);
  if (fields.length === 5) fields.unshift('0');
  const now = [date.getSeconds(), date.getMinutes(), date.getHours(), date.getDate(), date.getMonth() + 1, date.getDay()];
  return fields.every((field, i) => field.split(',').some((part) => {
    const [range, step = 1] = part.split('/');
    const [low, high = low] = range === '*' ? [0, 99] : range.split('-').map(Number);
    return now[i] >= low && now[i] <= high && (now[i] - low) % Number(step) === 0;
  }));
}

export function createRunner({ flows, credentials, onStep = () => {}, onError = () => {} }) {
  const byId = new Map(flows.map((f) => [f.id, { ...f, steps: new Map(f.nodes.map((n) => [n.name, n])) }]));
  const secrets = new Map(credentials.map((c) => [c.id, c.data]));
  const tokens = new Map();
  let running = 0;

  const secretOf = (node) => secrets.get(Object.values(node.credentials)[0].id);
  /** Values starting with "=" are expressions, with one {{ }} block each in these workflows. */
  const value = (raw, scope) => {
    if (typeof raw !== 'string' || !raw.startsWith('=')) return raw;
    const code = /^=\{\{([^]*)\}\}$/.exec(raw);
    if (!code) throw new Error('Unsupported expression: ' + raw);
    return compile(Function, ['$json', '$'], `return (${code[1]});`)(scope.$json, scope.$);
  };

  async function token(secret, fresh) {
    const known = tokens.get(secret);
    if (known && !fresh && known.until > Date.now()) return known.value;
    const r = await fetch(secret.accessTokenUrl, { method: 'POST', body: new URLSearchParams({ grant_type: 'client_credentials', client_id: secret.clientId, client_secret: secret.clientSecret, scope: secret.scope }), signal: AbortSignal.timeout(10000) });
    const answer = await r.json();
    if (!r.ok) throw new Error(`${answer.error}: ${answer.error_description}`);
    tokens.set(secret, { value: answer.access_token, until: Date.now() + (answer.expires_in - 60) * 1000 });
    return answer.access_token;
  }

  async function call(node, scope) {
    const p = node.parameters, secret = secretOf(node);
    const url = new URL(value(p.url, scope));
    const headers = Object.fromEntries((p.headerParameters?.parameters || []).map((h) => [h.name, h.value]));
    if (p.genericAuthType === 'httpQueryAuth') url.searchParams.set(secret.name, secret.value);
    if (p.genericAuthType === 'httpHeaderAuth') headers[secret.name] = secret.value;
    const body = p.sendBody ? value(p.jsonBody, scope) : undefined;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const once = async (fresh) => {
      if (p.genericAuthType === 'oAuth2Api') headers.Authorization = 'Bearer ' + (await token(secret, fresh));
      return fetch(url, { method: value(p.method, scope), headers, body, signal: AbortSignal.timeout(p.options.timeout) });
    };
    try {
      let r = await once(false);
      if (r.status === 401 && p.genericAuthType === 'oAuth2Api') r = await once(true);
      const text = await r.text();
      const isJson = /json/.test(r.headers.get('content-type') || '') && text;
      return { body: isJson ? JSON.parse(text) : text, headers: Object.fromEntries(r.headers), statusCode: r.status, statusMessage: r.statusText };
    } catch (e) { throw new Error(e.cause?.message || e.message); }
  }

  const steps = {
    async code(node, { items, $, runIndex }) {
      const copy = structuredClone(items);
      const $input = { first: () => copy[0], all: () => copy };
      const result = await compile(AsyncFunction, ['$', '$input', '$runIndex'], node.parameters.jsCode)($, $input, runIndex);
      return [structuredClone(result)];
    },
    if(node, { items, scope }) {
      const out = [[], []];
      for (const item of items) {
        const ok = node.parameters.conditions.conditions.every((c) => { if (c.operator.operation !== 'true') throw new Error('Unsupported condition'); return Boolean(value(c.leftValue, scope(item))); });
        out[ok ? 0 : 1].push(item);
      }
      return out;
    },
    switch(node, { items, scope }) {
      const rules = node.parameters.rules.values.map((v) => v.conditions.conditions[0]);
      const out = rules.map(() => []);
      for (const item of items) { const i = rules.findIndex((c) => value(c.leftValue, scope(item)) === c.rightValue); if (i >= 0) out[i].push(item); }
      return out;
    },
    async executeWorkflow(node, { items, trail }) {
      const out = [];
      for (const item of items) out.push(...await execute(byId.get(node.parameters.workflowId.value), 'executeWorkflowTrigger', [item], { trail: [...trail, node.name] }));
      return [out];
    },
    async httpRequest(node, { items, scope }) {
      const out = [];
      for (const item of items) out.push({ json: await call(node, scope(item)) });
      return [out];
    },
    async emailSend(node, { items, scope }) {
      const p = node.parameters, out = [];
      for (const item of items) {
        const s = scope(item);
        await send(secretOf(node), { from: value(p.fromEmail, s), to: value(p.toEmail, s), subject: value(p.subject, s), text: value(p.text, s), html: value(p.html, s) });
        out.push({ json: { accepted: [value(p.toEmail, s)] } });
      }
      return [out];
    },
    crypto(node, { items, scope }) {
      const p = node.parameters;
      return [items.map((item) => {
        const made = p.action === 'hmac' ? createHmac('sha256', secretOf(node).hmacSecret).update(item.binary[p.binaryPropertyName]) : createHash('sha256').update(value(p.value, scope(item)));
        return { ...item, json: { ...item.json, [p.dataPropertyName]: made.digest(p.encoding) } };
      })];
    },
    async wait(node, { items, scope }) { await sleep(value(node.parameters.amount, scope(items[0])) * UNITS[node.parameters.unit]); return [items]; },
    splitInBatches(node, { items, memory }) {
      const m = (memory[node.name] ||= { left: [...items], done: [] });
      const batch = m.left.splice(0, node.parameters.batchSize);
      if (!batch.length) { delete memory[node.name]; return [m.done, []]; }
      m.done.push(...batch);
      return [[], batch];
    },
    respondToWebhook(node, { items, scope, respond }) {
      const p = node.parameters, s = scope(items[0]);
      respond?.({ status: value(p.options.responseCode, s), type: p.respondWith === 'json' ? 'application/json' : 'text/plain', body: String(value(p.responseBody, s)) });
      return [items];
    },
    noOp: (node, { items }) => [items],
  };
  for (const type of ['executeWorkflowTrigger', 'errorTrigger', 'scheduleTrigger', 'webhook']) steps[type] = steps.noOp;
  const typeOf = (node) => node.type.replace('n8n-nodes-base.', '');
  for (const f of flows) for (const n of f.nodes) if (!steps[typeOf(n)]) throw new Error(`Step type not supported: ${n.type}`);

  /** Runs one workflow from a start step and returns the output of its last step. */
  async function execute(flow, start, items, { respond, trail = [] } = {}) {
    const done = new Map(), memory = {};
    const history = (name) => { if (!flow.steps.has(name)) throw new Error(`No step called ${name}`); return done.get(name) || []; };
    const latest = (name) => { const h = history(name); if (!h.length) throw new Error(`Step ${name} has not run`); return structuredClone(h.at(-1)); };
    const $ = (name) => ({ get isExecuted() { return history(name).length > 0; }, first: () => latest(name)[0], all: () => latest(name) });
    const scope = (item) => ({ $json: item.json, $ });
    const first = flow.nodes.find((n) => n.name === start || typeOf(n) === start);
    const queue = [{ node: first, items }];
    let last = [];
    while (queue.length) {
      const job = queue.pop(), { node } = job;
      const began = Date.now(), tries = node.retryOnFail ? node.maxTries : 1;
      let out, error = '';
      for (let attempt = 1; !out; attempt++) {
        try { out = await steps[typeOf(node)](node, { items: job.items, runIndex: history(node.name).length, $, scope, memory, respond, trail }); }
        catch (e) {
          error = e.message;
          if (attempt < tries) await sleep(node.waitBetweenTries);
          else if (node.onError === 'continueRegularOutput') out = [[{ json: { error: { message: error } } }]];
          else { onStep({ flow, node, trail, ms: Date.now() - began, error }); throw Object.assign(e, { step: node.name }); }
        }
      }
      last = out.find((o) => o.length) || [];
      done.set(node.name, [...history(node.name), last]);
      onStep({ flow, node, trail, ms: Date.now() - began, error, result: last[0]?.json });
      const next = out.flatMap((o, i) => (o.length ? (flow.connections[node.name]?.main?.[i] || []).map((c) => ({ node: flow.steps.get(c.node), items: o })) : []));
      queue.push(...next.reverse());
    }
    return last;
  }

  /** A run started from outside. When it stops unexpectedly the error workflow runs, as in n8n. */
  async function run(flow, start, items, options) {
    running++;
    try { return await execute(flow, start, items, options); }
    catch (e) {
      onError(e, flow);
      const handler = byId.get(flow.settings.errorWorkflow);
      const report = { execution: { id: randomUUID(), error: { message: e.message }, lastNodeExecuted: e.step }, workflow: { id: flow.id, name: flow.name } };
      if (handler) await execute(handler, 'errorTrigger', [{ json: report }]).catch((again) => onError(again, handler));
      throw e;
    } finally { running--; }
  }

  const all = flows.flatMap((f) => f.nodes.map((node) => ({ flow: byId.get(f.id), node })));
  return {
    busy: () => running > 0,
    run: (id, start) => run(byId.get(id), start, [{ json: {} }]),
    /** Answers as soon as the workflow does; `finished` settles when the whole run is over. */
    webhook(method, name, { headers = {}, query = {}, raw = Buffer.alloc(0) } = {}) {
      const hook = all.find(({ node }) => typeOf(node) === 'webhook' && node.parameters.path === name && (node.parameters.httpMethod || 'GET') === method);
      const refuse = (status, message) => ({ answer: Promise.resolve({ status, type: 'application/json', body: JSON.stringify({ message }) }), finished: Promise.resolve() });
      if (!hook) return refuse(404, 'No such webhook');
      let body = {};
      try { if (raw.length) body = /json/.test(headers['content-type'] || '') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw.toString())); } catch { return refuse(422, 'The body is not valid JSON'); }
      const item = { json: { headers, query, params: {}, body }, ...(hook.node.parameters.options.rawBody ? { binary: { data: raw } } : {}) };
      const { promise: answer, resolve } = Promise.withResolvers();
      const finished = run(hook.flow, hook.node.name, [item], { respond: resolve }).then(
        () => resolve({ status: 200, type: 'application/json', body: '{}' }),
        () => resolve({ status: 500, type: 'application/json', body: '{"message":"Error in workflow"}' }));
      return { answer, finished, origin: hook.node.parameters.options.allowedOrigins };
    },
    /** Starts the scheduled workflows. Returns a function that stops them. */
    schedule() {
      const jobs = all.filter(({ node }) => typeOf(node) === 'scheduleTrigger');
      let second = 0;
      const timer = setInterval(() => {
        const now = new Date();
        if (Math.floor(now / 1000) === second) return;
        second = Math.floor(now / 1000);
        for (const { flow, node } of jobs) if (cronMatches(node.parameters.rule.interval[0].expression, now)) run(flow, node.name, [{ json: {} }]).catch(() => {});
      }, 200);
      return () => clearInterval(timer);
    },
  };
}

export const readBody = async (req, limit = 1e6) => {
  const chunks = [];
  let size = 0;
  for await (const c of req) { size += c.length; if (size > limit) throw new Error('too large'); chunks.push(c); }
  return Buffer.concat(chunks);
};

// Stand-alone: node live/runner.mjs <folder written by scripts/provision.mjs>. Serves /webhook/<path> like n8n does.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const folder = path.resolve(process.argv[2]);
  const files = fs.readdirSync(path.join(folder, 'workflows'));
  const runner = createRunner({
    flows: files.map((f) => JSON.parse(fs.readFileSync(path.join(folder, 'workflows', f), 'utf8'))),
    credentials: JSON.parse(fs.readFileSync(path.join(folder, 'credentials.json'), 'utf8')),
    onError: (e, flow) => console.error(`${flow.name} stopped at ${e.step}: ${e.message}`),
  });
  runner.schedule();
  http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' }); return res.end(); }
    const { answer, origin } = runner.webhook(req.method, url.pathname.replace('/webhook/', ''), { headers: req.headers, query: Object.fromEntries(url.searchParams), raw: await readBody(req) });
    const cors = origin ? { 'access-control-allow-origin': origin } : {};
    const { status, type, body } = await answer;
    res.writeHead(status, { 'content-type': type, ...cors }); res.end(body);
  }).listen(Number(process.env.PORT || 5678), '127.0.0.1');
}

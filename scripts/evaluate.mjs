// Measures the real model on the 20 scripted enquiries. Needs ANTHROPIC_API_KEY in .env. Costs well under one cent.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadLib, profile } from '../tests/load-lib.mjs';
import { completeConfig } from '../src/build.mjs';
import { readEnv } from './provision.mjs';

const env = { ...readEnv(fileURLToPath(new URL('../.env', import.meta.url))) };
if (!env.ANTHROPIC_API_KEY) { console.error('Set ANTHROPIC_API_KEY in .env first.'); process.exit(1); }
const lib = loadLib(), config = completeConfig(profile('home-services'), env);
const enquiries = JSON.parse(fs.readFileSync(new URL('../tests/enquiries.json', import.meta.url), 'utf8'));
const PRICE = { input: 0.1 / 1e6, output: 0.5 / 1e6 }; // claude-haiku-5-5, USD per token, December 2026

async function ask(e) {
  const body = lib.classificationRequest({ source: 'web_form', message: e.message }, config);
  const started = Date.now();
  for (let attempt = 1; ; attempt++) {
    const r = await fetch(config.services.anthropic + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': env.ANTHROPIC_API_KEY }, body: JSON.stringify(body) });
    const data = await r.json();
    if ([429, 500, 529].includes(r.status) && attempt < 4) { await new Promise((f) => setTimeout(f, 1000 * 2 ** attempt)); continue; }
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${data.error?.message}`);
    const { value, problem } = lib.readClassification({ ok: true, data });
    const result = value ? lib.applyRules(value, config) : null;
    return { id: e.id, expected: e.expected_category, got: result?.category ?? 'invalid: ' + problem, score: result?.score, language_ok: result?.language === e.expected_language,
      reason: result?.reason, summary: result?.summary, seconds: (Date.now() - started) / 1000, usd: data.usage.input_tokens * PRICE.input + data.usage.output_tokens * PRICE.output };
  }
}
const rows = [];
for (let i = 0; i < enquiries.length; i += 5) rows.push(...await Promise.all(enquiries.slice(i, i + 5).map(ask)));
const correct = rows.filter((r) => r.got === r.expected).length;
const report = { measured_at: new Date().toISOString(), model: config.ai.model, correct, total: rows.length, language_correct: rows.filter((r) => r.language_ok).length,
  slowest_seconds: Math.max(...rows.map((r) => r.seconds)), usd_per_lead: rows.reduce((s, r) => s + r.usd, 0) / rows.length, passed: correct >= 18, rows };
fs.writeFileSync(new URL('../tests/results/classification.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
console.table(rows.map(({ id, expected, got, score, seconds }) => ({ id, expected, got, score, seconds })));
console.log(`${correct}/${rows.length} correct, needs 18. ${report.usd_per_lead.toFixed(6)} USD per lead.`);
process.exit(report.passed ? 0 : 1);

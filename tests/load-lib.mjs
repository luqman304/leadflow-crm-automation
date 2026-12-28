import fs from 'node:fs';
import vm from 'node:vm';
/** Loads the n8n library code the same way the workflow builder does: joined into one script. */
export function loadLib() {
  const names = ['lead', 'classify', 'messages', 'crm', 'http'];
  const source = names.map((n) => fs.readFileSync(new URL(`../src/lib/${n}.js`, import.meta.url), 'utf8')).join('\n');
  return vm.runInThisContext(`(() => { ${source}\nreturn { normaliseForm, normaliseWhatsApp, cleanPhone, cleanEmail, uuidFromHash, classificationRequest, readClassification, applyRules, fallbackClassification, safeSummary, statusFor, planReplies, hotLeadAlert, CRM, assess }; })()`);
}
export const profile = (name) => JSON.parse(fs.readFileSync(new URL(`../config/${name}.json`, import.meta.url), 'utf8'));

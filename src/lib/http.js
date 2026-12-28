// Decides whether a call worked, and whether trying again is safe and useful.

function assess(raw, request, attempt) {
  const status = Number(raw.statusCode || 0);
  const data = raw.body;
  const thrown = raw.error ? String(raw.error.message || raw.error.description || raw.error) : '';
  let ok = status >= 200 && status < 300 && !thrown;
  let error = '';
  // Slack and the ledger answer 200 even when they refuse the request.
  if (ok && ['slack', 'sheets'].includes(request.service) && !(data && data.ok === true)) {
    ok = false;
    error = (data && data.error) || 'unexpected reply';
  } else if (!ok) {
    const detail = data && (data.message || (data.error && (data.error.message || data.error)));
    error = (status ? 'HTTP ' + status : 'no connection') + ': ' + String(detail || thrown || 'no detail').slice(0, 300);
  }
  const refusedEarly = status === 429 || status === 503 || /ECONNREFUSED|ENOTFOUND|EAI_AGAIN/.test(thrown);
  const unclear = status === 0 || status === 408 || status >= 500 || (ok === false && status === 200 && /lock|timed out/i.test(error));
  const badLogin = /invalid_client|unauthorized|AADSTS|401|403/i.test(thrown);
  // After a timeout the other side may have done the work, so only repeatable calls are tried again.
  const retry = !ok && !badLogin && attempt < (request.max_attempts || 4) && (refusedEarly || (unclear && request.repeatable === true));
  const asked = Number(raw.headers && raw.headers['retry-after']);
  const wait_seconds = Math.min(asked > 0 ? asked : Math.pow(2, attempt - 1), 15);
  return { ok, status, data, error: ok ? '' : `${request.service} ${error}`, attempt, retry, wait_seconds };
}

/**
 * LeadFlow ledger: a small, locked API in front of a Google Sheet.
 *
 * Why a script and not the plain Sheets API: every write here runs under one lock, so a repeated
 * submission can never create a second row and two leads can never take the same owner turn.
 *
 * Install: Extensions > Apps Script, paste this file, run setup() once, then deploy as a web app
 * (execute as: me, access: anyone). setup() prints the API key to use as SHEETS_API_KEY.
 */
var LEAD_COLUMNS = [
  'lead_id', 'received_at', 'status', 'category', 'score', 'name', 'summary', 'owner', 'reply_seconds',
  'review_flag', 'source', 'email', 'phone', 'message', 'postcode', 'language', 'reason',
  'whatsapp_opt_in', 'reply_channels', 'replied_at', 'alerted_at', 'crm_system', 'crm_status', 'crm_id',
  'crm_link', 'qualified_at', 'reminder_1_at', 'reminder_2_at', 'duplicate_of', 'message_ids',
  'last_message_at', 'attempts', 'claimed_at', 'last_error', 'sample_data'
];
var LOG_COLUMNS = ['timestamp', 'lead_id', 'workflow', 'input_summary', 'steps', 'result', 'actions', 'errors'];
var WHATSAPP_WINDOW_MS = 24 * 3600 * 1000;

function setup() {
  var book = SpreadsheetApp.getActiveSpreadsheet();
  prepareSheet_(book, 'Leads', LEAD_COLUMNS);
  prepareSheet_(book, 'Log', LOG_COLUMNS);
  var props = PropertiesService.getScriptProperties();
  props.setProperty('SHEET_ID', book.getId());
  if (!props.getProperty('API_KEY')) props.setProperty('API_KEY', Utilities.getUuid() + Utilities.getUuid());
  console.log('SHEETS_API_KEY=' + props.getProperty('API_KEY'));
}

function prepareSheet_(book, name, columns) {
  var sheet = book.getSheetByName(name) || book.insertSheet(name);
  sheet.getRange(1, 1, 1, columns.length).setValues([columns]).setFontWeight('bold');
  sheet.setFrozenRows(1);
}

function doPost(e) {
  var props = PropertiesService.getScriptProperties();
  if (!e.parameter || !e.parameter.key || e.parameter.key !== props.getProperty('API_KEY')) {
    return reply_({ ok: false, error: 'unauthorized' });
  }
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
    var request = JSON.parse(e.postData.contents);
    var action = ACTIONS[request.action];
    if (!action) return reply_({ ok: false, error: 'unknown action: ' + request.action });
    var result = action(request, SpreadsheetApp.openById(props.getProperty('SHEET_ID')));
    SpreadsheetApp.flush();
    result.ok = true;
    return reply_(result);
  } catch (err) {
    return reply_({ ok: false, error: String(err && err.message || err) });
  } finally {
    lock.releaseLock();
  }
}

function reply_(body) {
  return ContentService.createTextOutput(JSON.stringify(body)).setMimeType(ContentService.MimeType.JSON);
}

var ACTIONS = {
  ping: function () { return { pong: true }; },

  /** Stores the raw lead before anything else happens to it. Safe to call twice with the same lead. */
  save_raw: function (request, book) {
    var lead = request.lead;
    var now = new Date().toISOString();
    var rows = readLeads_(book);
    var messageId = lead.message_id || lead.lead_id;

    var seen = rows.filter(function (r) {
      return r.lead_id === lead.lead_id || String(r.message_ids).split(' ').indexOf(messageId) !== -1;
    })[0];
    if (seen) return { is_new: false, appended: false, lead: seen };

    if (lead.source === 'whatsapp') {
      var open = rows.filter(function (r) {
        return r.source === 'whatsapp' && r.phone === lead.phone &&
          Date.now() - Date.parse(r.last_message_at) < WHATSAPP_WINDOW_MS;
      }).pop();
      if (open) {
        var merged = writeFields_(book, open, {
          message: (open.message + '\n' + lead.message).slice(-8000),
          message_ids: open.message_ids + ' ' + messageId,
          last_message_at: now
        });
        return { is_new: false, appended: true, lead: merged };
      }
    }

    var previous = rows.filter(function (r) {
      return (lead.email && r.email === lead.email) || (lead.phone && r.phone === lead.phone);
    });
    var known = previous.filter(function (r) { return r.crm_id && r.crm_system === request.crm_system; }).pop();
    var last = previous[previous.length - 1];
    var row = {};
    LEAD_COLUMNS.forEach(function (c) { row[c] = lead[c] === undefined || lead[c] === null ? '' : lead[c]; });
    row.status = lead.status || 'received';
    row.message_ids = messageId;
    row.last_message_at = now;
    row.claimed_at = now;
    row.attempts = 1;
    row.duplicate_of = previous.length ? previous[0].lead_id : '';
    row.owner = last ? last.owner : '';
    row.crm_id = known ? known.crm_id : '';
    row.crm_link = known ? known.crm_link : '';
    appendRow_(book, 'Leads', LEAD_COLUMNS, row);
    var gap = (request.min_minutes_between_replies || 0) * 60000;
    var recent = previous.some(function (r) { return r.status !== 'spam' && Date.now() - Date.parse(r.received_at) < gap; });
    return { is_new: true, appended: false, recent_contact: recent, lead: row };
  },

  /** Updates a lead. Creates the row if the first save failed, so a late recovery of the sheet loses nothing. */
  update: function (request, book) {
    var current = findLead_(book, request.lead.lead_id);
    if (!current) {
      var row = {};
      LEAD_COLUMNS.forEach(function (c) { row[c] = request.lead[c] === undefined ? '' : request.lead[c]; });
      Object.keys(request.fields || {}).forEach(function (k) { row[k] = request.fields[k]; });
      appendRow_(book, 'Leads', LEAD_COLUMNS, row);
      current = findLead_(book, request.lead.lead_id);
    } else {
      current = writeFields_(book, current, request.fields || {});
    }
    if (request.owners && request.owners.length && !current.owner) {
      var props = PropertiesService.getScriptProperties();
      var turn = Number(props.getProperty('OWNER_TURN') || 0);
      props.setProperty('OWNER_TURN', String(turn + 1));
      current = writeFields_(book, current, { owner: request.owners[turn % request.owners.length] });
    }
    if (request.log) appendRow_(book, 'Log', LOG_COLUMNS, request.log);
    return { lead: current };
  },

  log: function (request, book) {
    appendRow_(book, 'Log', LOG_COLUMNS, request.log);
    return {};
  },

  /** Leads whose run died part way, and leads the CRM refused. Claiming stops two runs taking the same lead. */
  claim_recovery: function (request, book) {
    var now = Date.now();
    var stale = request.stale_minutes * 60000;
    var picked = readLeads_(book).filter(function (r) {
      if (now - Date.parse(r.claimed_at) < stale) return false;
      if (r.status === 'received') return Number(r.attempts) < request.max_attempts;
      return r.crm_status === 'failed' && r.status !== 'spam';
    }).slice(0, request.limit || 5);
    return {
      leads: picked.map(function (r) {
        return writeFields_(book, r, { claimed_at: new Date().toISOString(), attempts: Number(r.attempts || 0) + 1 });
      }),
      exhausted: readLeads_(book).filter(function (r) {
        return r.status === 'received' && Number(r.attempts) >= request.max_attempts &&
          now - Date.parse(r.claimed_at) >= stale;
      }).map(function (r) { return writeFields_(book, r, { status: 'needs_attention' }); })
    };
  },

  /** Qualified leads that are due a first or a final reminder. */
  followups: function (request, book) {
    var now = Date.now();
    var due = [];
    readLeads_(book).forEach(function (r) {
      if (r.status !== 'qualified' || !r.crm_id || !r.qualified_at) return;
      var hours = (now - Date.parse(r.qualified_at)) / 3600000;
      if (hours >= request.final_hours && !r.reminder_2_at) due.push({ level: 2, hours: Math.floor(hours), lead: r });
      else if (hours >= request.first_hours && !r.reminder_1_at && !r.reminder_2_at) due.push({ level: 1, hours: Math.floor(hours), lead: r });
    });
    return { due: due };
  }
};

function readLeads_(book) {
  var values = book.getSheetByName('Leads').getDataRange().getValues();
  var header = values[0];
  return values.slice(1).map(function (cells, i) {
    var row = { _row: i + 2 };
    header.forEach(function (name, c) {
      var v = cells[c];
      row[name] = v instanceof Date ? v.toISOString() : v;
    });
    row.phone = String(row.phone || '');
    row.message_ids = String(row.message_ids || '');
    return row;
  });
}

function findLead_(book, id) {
  return readLeads_(book).filter(function (r) { return r.lead_id === id; })[0];
}

function writeFields_(book, row, fields) {
  var sheet = book.getSheetByName('Leads');
  Object.keys(fields).forEach(function (name) {
    var column = LEAD_COLUMNS.indexOf(name);
    if (column === -1) throw new Error('unknown column: ' + name);
    sheet.getRange(row._row, column + 1).setValue(cell_(fields[name]));
    row[name] = fields[name];
  });
  return row;
}

function appendRow_(book, sheetName, columns, row) {
  var sheet = book.getSheetByName(sheetName);
  var cells = columns.map(function (c) { return cell_(row[c]); });
  sheet.getRange(sheet.getLastRow() + 1, 1, 1, cells.length).setValues([cells]);
}

/** Customers control this text. The leading apostrophe stops Sheets running it as a formula. */
function cell_(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string' && /^[=+\-@\t\r']/.test(value)) return "'" + value;
  return value;
}

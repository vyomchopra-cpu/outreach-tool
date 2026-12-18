/**
 * Only file in either project allowed to call SpreadsheetApp / Sheets API.
 * Column order here must match docs/SCHEMA.md exactly — test/qa.mjs asserts it.
 */

const SHEET_ID = '1pw_BtBwaHOvAWIq66HvB81OfkMP_9rVRWK7Y3OiSjRc';

const SCHEMA = {
  Senders: ['email', 'display_name', 'status', 'ramp_start_date', 'daily_cap_override',
    'timezone', 'agent_version', 'last_heartbeat', 'secret_hash', 'consent_recorded_at',
    'capabilities', 'sends_expire_at', 'sends_granted_by'],
  Campaigns: ['id', 'name', 'status', 'subject', 'preheader', 'body_source', 'sender_pool',
    'tz_mode', 'send_window', 'interval_minutes', 'created_by', 'created_at',
    'exec_approved_by', 'exec_approved_at', 'seed_passed_at', 'canary_released_at',
    'projected_completion', 'track_opens', 'track_clicks', 'request_ref',
    // automatic flow
    'auto_mode', 'auto_started_by', 'auto_started_at', 'seed_run_tag', 'canary_launched_at', 'auto_note', 'list_id',
    // self-serve and follow-ups: who must approve each campaign, and what a follow-up is a follow-up OF
    'approval_policy', 'followup_of', 'followup_segment', 'reply_check_by', 'reply_check_at', 'reply_check_note',
    // '1' = the person who pressed Send chose to skip the test email and the first-five check
    'skip_checks',
    // content rules an admin waived for this campaign: comma-separated check names (see preflightOverridable_)
    'preflight_overrides',
    // one optional file sent with every email of the campaign; the file itself is in the Attachments tab
    'attachment_name', 'attachment_bytes',
    // 'TRUE' = the first mail goes without the open pixel; its follow-ups carry it (campaignTracking_ in Config.gs)
    'skip_first_pixel'],
  Recipients: ['id', 'campaign_id', 'email', 'first_name', 'last_name', 'company', 'title',
    'recipient_tz', 'custom', 'assigned_sender', 'status', 'status_reason', 'verify_status', 'meeting_at'],
  Queue: ['id', 'campaign_id', 'recipient_id', 'sender_email', 'due_at_utc', 'status',
    'attempts', 'idempotency_key', 'sent_message_id', 'sent_at', 'error', 'tracking_id'],
  Signals: ['ts', 'sender_email', 'kind', 'gmail_message_id', 'in_reply_to', 'from_header',
    'matched_recipient_id'],
  Suppression: ['email', 'reason', 'source', 'added_at'],
  Events: ['ts', 'actor', 'type', 'campaign_id', 'recipient_id', 'sender_email', 'detail'],
  Health: ['date', 'sender_email', 'sent', 'bounced', 'replied', 'unsubscribed',
    'bounce_rate', 'complaint_rate'],
  // Single-purpose global KV store: kill_switch, and one row per halted
  // sender/campaign when the bounce/complaint circuit breaker trips.
  Control: ['key', 'value', 'updated_at', 'updated_by'],
  // Time-boxed console access, granted from the dashboard instead of a code
  // edit + redeploy — see admin/Access.gs. ADMIN_ALLOWLIST (shared/Config.gs)
  // is the standing/permanent list; this is the temporary one.
  AccessGrants: ['email', 'display_name', 'granted_by', 'granted_at', 'expires_at', 'revoked', 'note', 'role'],
  // Append-only detector output — see admin/Monitor.gs.
  Incidents: ['ts', 'severity', 'detector', 'summary', 'detail', 'notified'],
  /**
   * The core of the tool: an operator asks a senior exec "let me send mail
   * from your account for N days", and the exec — signed in as themselves,
   * on their own agent page — is the one who says yes and picks the N.
   *
   * This row is the audit record of that decision. The live capability it
   * produces lives on the Senders row (sends_expire_at / sends_granted_by),
   * written by the same authenticated action in gateway/AgentApi.gs.
   *
   * claim_token is what makes the exec's approval link work without the
   * gateway (ANYONE_ANONYMOUS, no Google auth layer at all) having to trust
   * a self-asserted email: unguessable, single-use, burned on approval, and
   * only ever delivered to the delegator's own address.
   */
  Delegations: ['id', 'claim_token', 'requested_by', 'delegator_email', 'days_requested',
    'reason', 'status', 'created_at', 'days_approved', 'approval_mode',
    'decided_at', 'revoked_by', 'revoked_at'],

  /**
   * Append-only open/click log — see gateway/Tracking.gs.
   *
   * Every row is one HTTP request from a mail client, not one human action:
   * image prefetching means a single delivered message can produce several
   * rows, or one from a machine that nobody ever read. Deliberately stores
   * the raw events and leaves interpretation to the reporting layer, so a
   * later change of mind about what counts as an "open" can be applied to
   * history rather than only to new data.
   *
   * No IP address, by choice. The user agent is kept because it is what
   * distinguishes a proxy prefetch from a person; an IP would add little and
   * is personal data we have no reason to hold.
   */
  Tracking: ['ts', 'kind', 'campaign_id', 'recipient_id', 'sender_email',
    'url', 'user_agent', 'machine_suspected'],

  /**
   * Saved audiences. A list outlives any one campaign: attaching it to a campaign
   * COPIES its members into Recipients (sender assignment happens then, against that
   * campaign's own sender pool), so the same list can be reused with different
   * senders. Archived rather than deleted — campaigns started from it keep their
   * history.
   */
  /**
   * One row per sender's decision on one campaign. Append-only; the latest row for
   * (campaign, sender) is the answer. See shared/Approval.gs.
   */
  CampaignApprovals: ['campaign_id', 'sender_email', 'decision', 'decided_at', 'decided_by'],

  /**
   * Things that need a person, with a lifecycle. Replaces the append-only Incidents log, which
   * could never resolve: it kept alerts about a sender removed months ago beside a headline that
   * said everything was fine. An issue is opened when a detector first sees a condition, refreshed
   * while it persists, and RESOLVED BY THE SYSTEM the moment it clears (admin/Issues.gs).
   * subject_key identifies the condition ('agent_dead:asha@…'), so it is never opened twice.
   */
  Issues: ['id', 'kind', 'subject_key', 'campaign_id', 'sender_email', 'people', 'severity', 'state',
    'summary', 'detail', 'opened_at', 'last_seen_at', 'resolved_at', 'resolved_by',
    'assigned_to', 'due_date', 'requester_email', 'notified', 'note'],
  Lists: ['id', 'name', 'created_by', 'created_at', 'member_count', 'source_file', 'status',
    // a follow-up list remembers what it was built from and the reply check that went with it
    'followup_of', 'followup_segment', 'reply_check_by', 'reply_check_at', 'reply_check_note'],
  ListMembers: ['list_id', 'email', 'first_name', 'last_name', 'company', 'title',
    'recipient_tz', 'custom', 'verify_status', 'member_id'],
  // A campaign's attached file, as base64 text cut into cell-sized pieces (see shared/Attachment.gs for why here).
  Attachments: ['id', 'campaign_id', 'name', 'mime_type', 'size_bytes', 'seq', 'chunk', 'uploaded_by', 'uploaded_at'],
};

/**
 * One tab of a DIFFERENT spreadsheet, as raw header + rows — used to read the
 * campaign-request form's responses. Lives here because this is the only file
 * that touches SpreadsheetApp. Read-only by construction: it returns values and
 * offers no way to write back to that sheet.
 */
function readExternalTab_(spreadsheetId, tabName) {
  const sheet = SpreadsheetApp.openById(spreadsheetId).getSheetByName(tabName);
  if (!sheet) throw new Error('Tab "' + tabName + '" was not found in the request sheet');
  const values = sheet.getDataRange().getValues();
  if (values.length < 1) return { headers: [], rows: [] };
  return { headers: values[0].map(String), rows: values.slice(1) };
}

/** Bootstraps any missing tab with its header row. Idempotent — safe to call every deploy. */
function ensureSchema_() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  Object.keys(SCHEMA).forEach(function (tabName) {
    let sheet = ss.getSheetByName(tabName);
    if (!sheet) {
      sheet = ss.insertSheet(tabName);
    }
    const headers = SCHEMA[tabName];
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  });
}

/**
 * Creates one tab (with its header) if it does not exist yet. Lets a feature that
 * adds a tab work the first time it is used, instead of waiting for someone to
 * remember to run the bootstrap step after a deploy.
 */
function ensureTab_(tabName) {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  if (ss.getSheetByName(tabName)) return;
  const sheet = ss.insertSheet(tabName);
  sheet.getRange(1, 1, 1, SCHEMA[tabName].length).setValues([SCHEMA[tabName]]);
}

/**
 * Brings the Sheet's tabs and header rows up to date with SCHEMA, once per
 * release: the last version it migrated for is remembered in Control. Releases
 * keep appending columns (tracking flags, request_ref, ...) and a header that is
 * missing makes those fields silently unwritable. Called when the console loads;
 * the check is one small read, the migration itself runs only after a deploy.
 */
function migrateSchemaIfNeeded_() {
  const row = findRow_('Control', 'schema_version');
  if (row && row.value === AGENT_VERSION) return false;
  ensureSchema_();
  upsertRow_('Control', { key: 'schema_version', value: AGENT_VERSION, updated_at: new Date(), updated_by: 'system:migrate' });
  return true;
}

// Primary key per tab. null = append-only log, no update/delete by design.
const PRIMARY_KEY = {
  Senders: 'email',
  Campaigns: 'id',
  Recipients: 'id',
  Queue: 'id',
  Signals: null,
  Suppression: 'email',
  Events: null,
  Health: null, // composite (date, sender_email) — see upsertHealth_
  Control: 'key',
  AccessGrants: 'email',
  Incidents: null,
  Delegations: 'id',
  Tracking: null, // append-only event log
  CampaignApprovals: null, // append-only decisions
  Issues: 'id',
  Lists: 'id',
  ListMembers: 'member_id', // list_id + ':' + email, so verification can patch a member in place
  Attachments: 'id', // campaign id + '-a' + piece number
};

/** Global kill switch, checked by the agent every tick before it does anything else. */
function isKillSwitchOn_() {
  const row = findRow_('Control', 'kill_switch');
  return !!row && row.value === 'on';
}

function setKillSwitch_(on, actor) {
  upsertRow_('Control', { key: 'kill_switch', value: on ? 'on' : 'off', updated_at: new Date(), updated_by: actor });
  logEvent_(actor, 'halt', { detail: { action: on ? 'kill_switch_on' : 'kill_switch_off' } });
}

/**
 * Stops ONE sender and nobody else. A sender whose mail is bouncing is a problem with that sender's list or reputation;
 * it is no reason to stop every other person's campaigns. The reason is kept in Control so the console can say why, and
 * only a person puts the sender back (resumeSender_), which also restarts the count of bounces that led here.
 */
/** Why a sender was paused ('' if it is not). The Control keys for pausing live only in this file. */
function senderPauseReason_(email) {
  const row = findRow_('Control', 'sender_paused:' + email);
  return row && row.value ? String(row.value) : '';
}
/** When a person last resumed this sender (ms since epoch, 0 if never); bounces before it no longer count. */
function bounceBaselineMs_(email) {
  const row = findRow_('Control', 'bounce_baseline:' + email);
  return row && row.value ? new Date(row.value).getTime() : 0;
}
/**
 * Pixel safety state. The admin's health check writes it (admin/TrackingCheck.gs); the gateway reads it when it hands
 * out mail (pixelGuard_). These Control keys live only in this file.
 *   pixel_health     value 'ok' or 'fail: <what>', updated_at = when checked
 *   pixel_blocklist  value '' (clean), 'listed: <list>' or 'unchecked: <why>', updated_at = when checked
 */
function pixelHealthRecord_() {
  const row = findRow_('Control', 'pixel_health');
  if (!row || !row.value) return null;
  return { ok: String(row.value) === 'ok', atMs: new Date(row.updated_at).getTime() || 0, detail: String(row.value) };
}
function setPixelHealth_(ok, detail) {
  upsertRow_('Control', { key: 'pixel_health', value: ok ? 'ok' : 'fail: ' + (detail || 'no image'),
    updated_at: new Date(), updated_by: 'system:pixel-check' });
}
function pixelBlocklistRecord_() {
  const row = findRow_('Control', 'pixel_blocklist');
  const value = row && row.value ? String(row.value) : '';
  return {
    listedOn: value.indexOf('listed: ') === 0 ? value.slice(8) : '',
    unchecked: value.indexOf('unchecked: ') === 0 ? value.slice(11) : '',
    atMs: row ? (new Date(row.updated_at).getTime() || 0) : 0,
  };
}
function setPixelBlocklist_(value) {
  upsertRow_('Control', { key: 'pixel_blocklist', value: value || '', updated_at: new Date(), updated_by: 'system:pixel-check' });
}

function pauseSender_(email, reason, actor) {
  const row = findRow_('Senders', email);
  if (!row || row.status !== 'active') return false;
  updateRow_('Senders', email, { status: 'paused' });
  upsertRow_('Control', { key: 'sender_paused:' + email, value: reason, updated_at: new Date(), updated_by: actor });
  logEvent_(actor, 'halt', { senderEmail: email, detail: { action: 'sender_paused', reason: reason } });
  return true;
}
function resumeSender_(email, actor) {
  const row = findRow_('Senders', email);
  if (!row || row.status !== 'paused') return false;
  updateRow_('Senders', email, { status: 'active' });
  const now = new Date();
  upsertRow_('Control', { key: 'sender_paused:' + email, value: '', updated_at: now, updated_by: actor });
  // Bounces before this moment were looked at by a person; only new ones count towards pausing again.
  upsertRow_('Control', { key: 'bounce_baseline:' + email, value: now.toISOString(), updated_at: now, updated_by: actor });
  logEvent_(actor, 'admin_action', { senderEmail: email, detail: { action: 'sender_resumed' } });
  return true;
}
// Columns holding structured data — JSON-stringified on write, parsed on read.
const JSON_COLUMNS = {
  Recipients: ['custom'],
  Events: ['detail'],
  Senders: ['capabilities'],
  ListMembers: ['custom'],
};

function sheet_(tabName) {
  if (!SCHEMA[tabName]) throw new Error('Unknown tab: ' + tabName);
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const sheet = ss.getSheetByName(tabName);
  if (!sheet) throw new Error('Tab not found, run ensureSchema_() first: ' + tabName);
  return sheet;
}

function encodeCell_(tabName, col, value) {
  if ((JSON_COLUMNS[tabName] || []).indexOf(col) !== -1) {
    return JSON.stringify(value === undefined ? null : value);
  }
  if (value instanceof Date) return value.toISOString();
  return value === undefined || value === null ? '' : value;
}

function decodeCell_(tabName, col, raw) {
  if ((JSON_COLUMNS[tabName] || []).indexOf(col) !== -1) {
    if (raw === '' || raw === null || raw === undefined) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
  }
  // Sheets auto-converts ISO-looking strings to Date cells; normalize back to ISO string
  // so every caller gets a consistent type regardless of how the cell was entered.
  if (raw instanceof Date) return raw.toISOString();
  return raw;
}

function rowToObj_(tabName, headers, rowArray) {
  const obj = {};
  headers.forEach(function (col, i) {
    obj[col] = decodeCell_(tabName, col, rowArray[i]);
  });
  return obj;
}

function objToRow_(tabName, headers, obj) {
  return headers.map(function (col) {
    return encodeCell_(tabName, col, obj[col]);
  });
}

/**
 * Appends one row. Caller supplies all schema columns it cares about;
 * omitted columns are written blank. Not locked by itself — callers doing
 * read-check-then-append (e.g. dedupe, idempotency) must wrap in withLock_.
 */
function appendRow_(tabName, obj) {
  const sheet = sheet_(tabName);
  const headers = SCHEMA[tabName];
  sheet.appendRow(objToRow_(tabName, headers, obj));
}

/**
 * Appends many rows in ONE write. appendRow_ costs a sheet open and a round trip
 * per row, which put a 1,500-person import past Apps Script's six-minute limit.
 *
 * opts.skipExistingBy: a column name. Rows whose value is already in the tab —
 * or repeats earlier in this batch — are skipped, which makes retrying after a
 * mid-run failure idempotent instead of writing duplicate primary keys.
 *
 * Takes NO lock of its own, and must not be called from inside withLock_'s
 * callback chain a second time: withLock_ is not re-entrant. A caller that does
 * read-check-append wraps the whole thing in ONE withLock_ at the top level.
 * Returns { appended, skipped }.
 */
function appendRows_(tabName, objs, opts) {
  const o = opts || {};
  if (!objs || objs.length === 0) return { appended: 0, skipped: 0 };
  const sheet = sheet_(tabName);
  const headers = SCHEMA[tabName];
  let rows = objs;
  let skipped = 0;
  if (o.skipExistingBy) {
    const col = headers.indexOf(o.skipExistingBy);
    if (col === -1) throw new Error('appendRows_: ' + tabName + ' has no column ' + o.skipExistingBy);
    const seen = {};
    const lastRow = sheet.getLastRow();
    if (lastRow >= 2) {
      sheet.getRange(2, col + 1, lastRow - 1, 1).getValues().forEach(function (r) { seen[String(r[0])] = true; });
    }
    rows = objs.filter(function (obj) {
      const key = String(obj[o.skipExistingBy]);
      if (seen[key]) { skipped++; return false; }
      seen[key] = true;
      return true;
    });
  }
  if (rows.length) {
    const start = sheet.getLastRow() + 1;
    sheet.getRange(start, 1, rows.length, headers.length)
      .setValues(rows.map(function (obj) { return objToRow_(tabName, headers, obj); }));
  }
  return { appended: rows.length, skipped: skipped };
}

/**
 * Patches many rows by primary key with ONE read and ONE write for the tab,
 * where updateRow_ costs a lock plus a full-tab read per row (about 1-2 s each).
 * patchesByKey: { '<primary key>': { column: value, ... }, ... }.
 *
 * Reads and rewrites only the span of columns the patches touch, across all
 * rows. That is safe ONLY while every writer to this tab holds the script lock
 * (updateRow_ and upsertRow_ do): a concurrent unlocked write to the same cells
 * between this read and this write would be lost. updateRowAt_ does not lock,
 * so do not use this on a tab the gateway writes that way (Queue). Recipients
 * is fine. Caller holds the lock. Returns { updated, missing: [keys not found] }.
 */
function updateRows_(tabName, patchesByKey) {
  const pk = PRIMARY_KEY[tabName];
  if (!pk) throw new Error(tabName + ' has no primary key, so rows cannot be addressed by key');
  const keys = Object.keys(patchesByKey || {});
  if (keys.length === 0) return { updated: 0, missing: [] };
  const sheet = sheet_(tabName);
  const headers = SCHEMA[tabName];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return { updated: 0, missing: keys };

  const touched = {};
  keys.forEach(function (k) { Object.keys(patchesByKey[k]).forEach(function (c) { touched[c] = true; }); });
  const idxs = Object.keys(touched).map(function (c) {
    const i = headers.indexOf(c);
    if (i === -1) throw new Error('updateRows_: ' + tabName + ' has no column ' + c);
    return i;
  });
  const lo = Math.min.apply(null, idxs);
  const width = Math.max.apply(null, idxs) - lo + 1;

  const pkIdx = headers.indexOf(pk);
  const pkCol = sheet.getRange(2, pkIdx + 1, lastRow - 1, 1).getValues();
  const block = sheet.getRange(2, lo + 1, lastRow - 1, width).getValues();
  const found = {};
  let updated = 0;
  for (let i = 0; i < pkCol.length; i++) {
    const key = String(pkCol[i][0]);
    const patch = patchesByKey[key];
    if (!patch) continue;
    found[key] = true;
    Object.keys(patch).forEach(function (c) {
      block[i][headers.indexOf(c) - lo] = encodeCell_(tabName, c, patch[c]);
    });
    updated++;
  }
  if (updated) sheet.getRange(2, lo + 1, lastRow - 1, width).setValues(block);
  return { updated: updated, missing: keys.filter(function (k) { return !found[k]; }) };
}

/** The rows approvalStateFromData_ (shared/Approval.gs) needs, for one campaign. */
function approvalInputsFor_(campaign) {
  ensureTab_('CampaignApprovals');
  return {
    senders: readRows_('Senders'),
    delegations: readRows_('Delegations', function (d) { return d.status === 'approved'; }),
    approvals: readRows_('CampaignApprovals', function (a) { return a.campaign_id === campaign.id; }),
  };
}

/** Records one sender's decision on one campaign. decidedBy differs from the sender only when they are the operator sending as themselves. */
function recordCampaignApproval_(campaignId, senderEmail, decision, decidedBy) {
  ensureTab_('CampaignApprovals');
  appendRow_('CampaignApprovals', {
    campaign_id: campaignId, sender_email: senderEmail, decision: decision,
    decided_at: new Date(), decided_by: decidedBy || senderEmail,
  });
}

/**
 * Every suppressed address as a lookup object, from ONE read. isSuppressed_
 * re-reads the whole tab per call, so an import loop used it N times.
 * Each value is the row's reason (always non-empty, so it still reads as true),
 * so a screen can say WHY someone is left out: a reply is not an opt-out.
 */
function suppressionSet_() {
  const set = {};
  readRows_('Suppression').forEach(function (r) { set[String(r.email).toLowerCase()] = String(r.reason || 'manual'); });
  return set;
}

/**
 * Returns every row as an object, each carrying a non-schema `_row` field
 * (1-indexed sheet row number) so updateRowAt_ can target it directly.
 * filterFn is optional: (obj) => boolean, applied after decoding.
 */
function readRows_(tabName, filterFn) {
  const sheet = sheet_(tabName);
  const headers = SCHEMA[tabName];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const values = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
  const out = [];
  for (let i = 0; i < values.length; i++) {
    const obj = rowToObj_(tabName, headers, values[i]);
    obj._row = i + 2;
    if (!filterFn || filterFn(obj)) out.push(obj);
  }
  return out;
}

function findRow_(tabName, pkValue) {
  const pk = PRIMARY_KEY[tabName];
  if (!pk) throw new Error(tabName + ' is append-only, has no primary key');
  const matches = readRows_(tabName, function (obj) { return obj[pk] === pkValue; });
  if (matches.length > 1) throw new Error('Duplicate primary key in ' + tabName + ': ' + pkValue);
  return matches[0] || null;
}

/** Writes a single row in place at a known sheet row number (from readRows_'s _row). */
function updateRowAt_(tabName, rowNumber, patch) {
  const sheet = sheet_(tabName);
  const headers = SCHEMA[tabName];
  const current = rowToObj_(tabName, headers, sheet.getRange(rowNumber, 1, 1, headers.length).getValues()[0]);
  const merged = Object.assign({}, current, patch);
  delete merged._row;
  sheet.getRange(rowNumber, 1, 1, headers.length).setValues([objToRow_(tabName, headers, merged)]);
  return merged;
}

/** Locked find-by-primary-key-then-patch. Use for anything Queue/Suppression/Senders related. */
function updateRow_(tabName, pkValue, patch) {
  return withLock_(function () {
    const existing = findRow_(tabName, pkValue);
    if (!existing) throw new Error('No row in ' + tabName + ' with key ' + pkValue);
    return updateRowAt_(tabName, existing._row, patch);
  });
}

/** Update if the primary key exists, otherwise append. Locked. */
function upsertRow_(tabName, obj) {
  const pk = PRIMARY_KEY[tabName];
  if (!pk) throw new Error(tabName + ' is append-only, use appendRow_');
  return withLock_(function () {
    const existing = findRow_(tabName, obj[pk]);
    if (existing) return updateRowAt_(tabName, existing._row, obj);
    appendRow_(tabName, obj);
    return obj;
  });
}

/**
 * Health has a composite key (date, sender_email) rather than a single PK column,
 * so it gets its own upsert instead of using PRIMARY_KEY/upsertRow_.
 */
function upsertHealth_(obj) {
  return withLock_(function () {
    const existing = readRows_('Health', function (r) {
      return r.date === obj.date && r.sender_email === obj.sender_email;
    })[0];
    if (existing) return updateRowAt_('Health', existing._row, obj);
    appendRow_('Health', obj);
    return obj;
  });
}

/** Every mutation that reads-then-writes must go through this. 30s wait, then fails loud. */
function withLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    throw new Error('Could not acquire store lock within 30s — another operation is stuck');
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

/** Convenience wrapper — every admin/agent action that isn't a raw send should log one of these. */
function logEvent_(actor, type, opts) {
  opts = opts || {};
  appendRow_('Events', {
    ts: new Date(),
    actor: actor,
    type: type,
    campaign_id: opts.campaignId || '',
    recipient_id: opts.recipientId || '',
    sender_email: opts.senderEmail || '',
    detail: opts.detail || null,
  });
}

/**
 * Suppression check — the "checked twice" half that lives at write time.
 * The other half (checked again immediately before send) lives in agent/Sender.gs.
 */
function isSuppressed_(email) {
  return !!findRow_('Suppression', email);
}

function addSuppression_(email, reason, source) {
  return withLock_(function () {
    if (findRow_('Suppression', email)) return; // permanent — never re-added, never overwritten
    appendRow_('Suppression', {
      email: email,
      reason: reason,
      source: source,
      added_at: new Date(),
    });
  });
}

/**
 * Saved lists — an audience that outlives any one campaign.
 *
 * Before this, every campaign started from a CSV upload and the people belonged
 * to that campaign alone, so a list had to be re-uploaded (and re-validated)
 * each time. A saved list is uploaded once, checked once, and then attached to
 * campaigns on demand.
 *
 * Attaching COPIES the members into Recipients rather than pointing at the list,
 * for two reasons. Sender assignment is per campaign (a sticky hash across THAT
 * campaign's sender pool), so the same list can go out under different senders
 * next time. And a campaign's audience must not change underneath it: editing or
 * archiving a list later never alters mail already queued.
 */
const LIST_MAX_MEMBERS = 10000;
const LIST_NAME_MAX = 80;

function newListId_() {
  return 'l' + Utilities.getUuid().split('-')[0];
}

/**
 * Validates a CSV once and stores the good rows. Rows that fail (bad address,
 * repeat) are counted and reported, not saved. Suppressed addresses ARE saved —
 * suppression changes over time, so it is applied again each time the list is
 * attached — but the count is shown so nobody is surprised by it.
 */
/** A list is its creator's: members work only with their own; admins with all. Returns who is asking. */
function requireListAccess_(listId) {
  const actor = requireMember_();
  assertOwnsList_(actor, callerRole_(), findRow_('Lists', listId));
  return actor;
}

function createListFromCsv(name, csvText, sourceFile) {
  const admin = requireMember_();
  return createListCore_(admin, name, csvText, sourceFile);
}

/**
 * The same, from a file dropped on the screen: CSV text, or an Excel workbook as base64 (kind 'xlsx').
 * Nothing is read from Drive — the bytes come from the person's own browser.
 */
function createListFromFile(name, fileName, kind, content) {
  const admin = requireMember_();
  const info = contactFileInfo_(fileName, kind, content);
  const result = createListCore_(admin, name, info.csv, fileName);
  if (info.guessed) result.emailColumn = info.guessed; // so the page can say which column it used
  return result;
}

function createListCore_(admin, name, csvText, sourceFile) {
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('Give the list a name');
  if (cleanName.length > LIST_NAME_MAX) throw new Error('List names are limited to ' + LIST_NAME_MAX + ' characters');
  ensureTab_('Lists');
  ensureTab_('ListMembers');

  const rows = parseCsv_(csvText).map(normalizeCsvRow_);
  if (rows.length === 0) throw new Error('That file has no rows');
  if (rows.length > LIST_MAX_MEMBERS) {
    throw new Error('That file has ' + rows.length + ' rows — lists are limited to ' + LIST_MAX_MEMBERS + '. Split it into two lists.');
  }

  const id = newListId_();
  const result = { id: id, name: cleanName, total: rows.length, saved: 0, invalid: 0, duplicates: 0, suppressedNow: 0, invalidRows: [] };

  withLock_(function () {
    const taken = readRows_('Lists', function (l) { return l.status !== 'archived'; })
      .some(function (l) { return String(l.name).toLowerCase() === cleanName.toLowerCase(); });
    if (taken) throw new Error('There is already a list called "' + cleanName + '"');

    const suppressed = suppressionSet_();
    const seen = {};
    const members = [];
    rows.forEach(function (row, i) {
      const email = String(row.email || '').toLowerCase().trim();
      if (!isValidEmail_(email)) {
        result.invalid++;
        if (result.invalidRows.length < 20) result.invalidRows.push({ row: i + 2, email: row.email });
        return;
      }
      if (seen[email]) { result.duplicates++; return; }
      seen[email] = true;
      if (suppressed[email]) result.suppressedNow++;
      const custom = {};
      Object.keys(row).forEach(function (col) {
        if (RECIPIENT_KNOWN_COLUMNS.indexOf(col) === -1) custom[col] = row[col];
      });
      members.push({
        list_id: id, email: email,
        first_name: row.first_name || '', last_name: row.last_name || '',
        company: row.company || '', title: row.title || '',
        recipient_tz: row.recipient_tz || '', custom: custom, verify_status: '', member_id: id + ':' + email,
      });
    });
    if (members.length === 0) throw new Error('No valid email addresses found in that file');
    appendRows_('ListMembers', members);
    appendRows_('Lists', [{
      id: id, name: cleanName, created_by: admin, created_at: new Date(),
      member_count: members.length, source_file: String(sourceFile || '').slice(0, 120), status: 'active',
    }]);
    result.saved = members.length;
  });

  logEvent_(admin, 'admin_action', { detail: { action: 'create_list', listId: id, name: cleanName,
    total: result.total, saved: result.saved, invalid: result.invalid, duplicates: result.duplicates } });
  return result;
}

/**
 * The three kinds of Suppression row a person sees, by the row's reason. A reply is held back too (the agent reads headers
 * only, so it cannot tell "stop" from "interested"), but it is not an opt-out and must not be called one.
 */
function suppressionGroup_(reason) {
  if (reason === 'replied') return 'replied';
  if (reason === 'bounce') return 'bounced';
  return 'optedOut';
}

function emptySkipped_() {
  return { optedOut: 0, replied: 0, bounced: 0 };
}

/** Plain lines for the screens, one per kind that has anyone in it, e.g. "2 people replied to an earlier campaign". */
function skippedLines_(skipped) {
  const out = [];
  const count = function (n, one, many) { return n + ' ' + (n === 1 ? one : many); };
  if (skipped.optedOut) out.push(count(skipped.optedOut, 'person', 'people') + ' asked not to be emailed');
  if (skipped.replied) out.push(count(skipped.replied, 'person', 'people') + ' replied to an earlier campaign (an admin can clear them on the Suppression tab)');
  if (skipped.bounced) out.push(count(skipped.bounced, 'address', 'addresses') + ' bounced before');
  return out;
}

/** Verified-bad addresses: they would bounce, so they are left out rather than sent to. */
function riskyBuckets_() {
  return ['invalid', 'disposable', 'spamtrap'];
}

/**
 * What a list looks like in plain numbers, so the screen can say "42 of 600 look risky and will be
 * skipped" instead of making someone read a table. suppressedNow and previouslyEmailed are computed
 * against today's opt-out list and every earlier campaign.
 */
function listSummary(listId) {
  requireListAccess_(listId);
  return listSummary_(listId);
}

function listSummary_(listId) {
  const list = findRow_('Lists', listId);
  if (!list) throw new Error('No such list');
  const members = readRows_('ListMembers', function (m) { return m.list_id === listId; });
  const suppressed = suppressionSet_();
  const contacted = {};
  readRows_('Recipients', function (r) { return r.status === 'sent' || r.status === 'replied' || r.status === 'bounced'; })
    .forEach(function (r) { contacted[String(r.email).toLowerCase()] = true; });
  const out = { id: list.id, name: list.name, total: members.length, risky: 0, unverified: 0, safe: 0, suppressed: 0, previouslyEmailed: 0,
    skipped: emptySkipped_(), verificationOn: reoonConfigured_() };
  members.forEach(function (m) {
    const email = String(m.email).toLowerCase();
    if (suppressed[email]) { out.suppressed++; out.skipped[suppressionGroup_(suppressed[email])]++; }
    if (contacted[email]) out.previouslyEmailed++;
    if (!m.verify_status) out.unverified++;
    else if (riskyBuckets_().indexOf(m.verify_status) !== -1) out.risky++;
    else if (m.verify_status === 'safe' || m.verify_status === 'valid') out.safe++;
  });
  out.sendable = out.total - out.suppressed - out.risky;
  out.skippedLines = skippedLines_(out.skipped);
  return out;
}

/**
 * Checks a saved list's addresses with Reoon, in chunks that each save their progress, so a long
 * list simply needs another press. This is "verify when the list comes in": it happens on the
 * list, before any campaign exists, so a bad address is known before anyone plans to send to it.
 */
function verifyListWithReoon(listId) {
  const admin = requireListAccess_(listId);
  const apiKey = reoonApiKey_();
  if (!apiKey) throw new Error('Address checking is not switched on yet — an admin needs to add the Reoon key.');
  const todo = readRows_('ListMembers', function (m) { return m.list_id === listId && !m.verify_status && m.member_id; });
  if (todo.length === 0) return { checked: 0, remaining: 0, buckets: {} };
  const startedAt = Date.now();
  const buckets = {};
  let checked = 0;
  for (let i = 0; i < todo.length; i += REOON_BATCH_SIZE) {
    if (Date.now() - startedAt > REOON_TIME_BUDGET_MS) break;
    const chunk = todo.slice(i, i + REOON_BATCH_SIZE);
    const responses = UrlFetchApp.fetchAll(chunk.map(function (m) { return { url: reoonUrlFor_(m.email, apiKey), muteHttpExceptions: true }; }));
    const patches = {};
    chunk.forEach(function (m, idx) {
      let bucket = 'unknown';
      try {
        const code = responses[idx].getResponseCode();
        bucket = code === 200 ? reoonClassify_(JSON.parse(responses[idx].getContentText()).status) : 'error_http_' + code;
      } catch (e) { bucket = 'error_parse'; }
      patches[m.member_id] = { verify_status: bucket };
      buckets[bucket] = (buckets[bucket] || 0) + 1;
    });
    withLock_(function () { updateRows_('ListMembers', patches); });
    checked += chunk.length;
  }
  logEvent_(admin, 'admin_action', { detail: { action: 'verify_list', listId: listId, checked: checked, buckets: buckets } });
  return { checked: checked, remaining: todo.length - checked, buckets: buckets };
}

/** Active lists with what an operator needs to choose one: size, age, how much is verified. */
function listSavedLists() {
  const actor = requireMember_();
  const mineOnly = callerRole_() !== 'admin';
  ensureTab_('Lists');
  ensureTab_('ListMembers');
  const lists = readRows_('Lists', function (l) {
    return l.status !== 'archived' && (!mineOnly || String(l.created_by || '').toLowerCase() === actor);
  });
  if (lists.length === 0) return [];
  const stats = {};
  readRows_('ListMembers').forEach(function (m) {
    const s = stats[m.list_id] || (stats[m.list_id] = { total: 0, verified: 0, safe: 0 });
    s.total++;
    if (m.verify_status) { s.verified++; if (m.verify_status === 'safe' || m.verify_status === 'valid') s.safe++; }
  });
  return lists
    .sort(function (a, b) { return new Date(b.created_at) - new Date(a.created_at); })
    .map(function (l) {
      const s = stats[l.id] || { total: 0, verified: 0, safe: 0 };
      return {
        id: l.id, name: l.name, createdBy: l.created_by, createdAt: l.created_at,
        memberCount: s.total, sourceFile: l.source_file || '',
        verifiedPct: s.total ? Math.round((s.verified / s.total) * 100) : 0,
        safePct: s.verified ? Math.round((s.safe / s.verified) * 100) : null,
      };
    });
}

function archiveList(listId) {
  const admin = requireListAccess_(listId);
  const list = findRow_('Lists', listId);
  if (!list) throw new Error('No such list: ' + listId);
  updateRow_('Lists', listId, { status: 'archived' });
  logEvent_(admin, 'admin_action', { detail: { action: 'archive_list', listId: listId } });
}

/**
 * Copies a saved list into a campaign's Recipients, in one write.
 *
 * Applies today's suppression list, skips anyone already on the campaign, assigns
 * each person a sender from THIS campaign's pool (same sticky hash as a CSV
 * import), and carries over any verification the list already has. Also reports
 * how many were emailed by a different campaign before — not blocked, because a
 * repeat touch can be intended, but never a surprise.
 */
function attachListToCampaign(listId, campaignId) {
  const admin = requireAdmin_();
  return attachListToCampaign_(listId, campaignId, admin);
}

function attachListToCampaign_(listId, campaignId, actor) {
  const list = findRow_('Lists', listId);
  if (!list || list.status === 'archived') throw new Error('No such list: ' + listId);
  const campaign = findRow_('Campaigns', campaignId);
  if (!campaign) throw new Error('No such campaign: ' + campaignId);
  if (campaign.status !== 'draft' && campaign.status !== 'preflight_passed') {
    throw new Error('Cannot add people to a campaign that has already launched (status: ' + campaign.status + ')');
  }
  const pool = String(campaign.sender_pool || '').split(',').filter(Boolean);
  if (pool.length === 0) throw new Error('Choose at least one sender before adding a list');

  const result = { added: 0, alreadyOnCampaign: 0, suppressed: 0, skipped: emptySkipped_(), risky: 0, missingTimezone: 0, previouslyEmailed: 0 };
  withLock_(function () {
    const members = readRows_('ListMembers', function (m) { return m.list_id === listId; });
    const onCampaign = {};
    const contactedBefore = {};
    readRows_('Recipients').forEach(function (r) {
      const email = String(r.email).toLowerCase();
      if (r.campaign_id === campaignId) onCampaign[email] = true;
      else if (r.status === 'sent' || r.status === 'replied' || r.status === 'bounced') contactedBefore[email] = true;
    });
    const suppressed = suppressionSet_();
    const toAdd = [];
    members.forEach(function (m) {
      const email = String(m.email).toLowerCase();
      if (onCampaign[email]) { result.alreadyOnCampaign++; return; }
      if (suppressed[email]) { result.suppressed++; result.skipped[suppressionGroup_(suppressed[email])]++; return; }
      if (riskyBuckets_().indexOf(m.verify_status) !== -1) { result.risky++; return; }
      if (campaign.tz_mode === 'recipient' && !m.recipient_tz) { result.missingTimezone++; return; }
      if (contactedBefore[email]) result.previouslyEmailed++;
      onCampaign[email] = true;
      toAdd.push({
        id: campaignId + '-r' + Utilities.getUuid().split('-')[0],
        campaign_id: campaignId, email: email,
        first_name: m.first_name || '', last_name: m.last_name || '',
        company: m.company || '', title: m.title || '',
        recipient_tz: m.recipient_tz || '', custom: m.custom || {},
        assigned_sender: stickySenderForEmail_(email, pool),
        status: 'queued', status_reason: '', verify_status: m.verify_status || '',
      });
    });
    appendRows_('Recipients', toAdd);
    result.added = toAdd.length;
  });
  result.skippedLines = skippedLines_(result.skipped);
  logEvent_(actor, 'admin_action', { campaignId: campaignId, detail: { action: 'attach_list', listId: listId, result: result } });
  return result;
}

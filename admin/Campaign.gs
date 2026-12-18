/**
 * Campaign CRUD + preview, called from ui/Index.html via google.script.run.
 * Every function starts with requireAdmin_() — the web app auth gate in
 * Code.gs only covers doGet; google.script.run calls bypass it.
 */

function newCampaignId_() {
  return 'c' + Utilities.getUuid().split('-')[0];
}

/**
 * The one place a campaign's status changes. Every writer used to set the
 * string directly, so nothing stopped a halted campaign being moved back to
 * 'canary' or a running one back to 'preflight_passed'.
 *
 * Read-check-write rather than a true compare-and-set: updateRow_ takes its
 * own lock and Apps Script locks are not re-entrant, so holding one here would
 * deadlock. With a handful of operators the window is a few milliseconds; a
 * real CAS arrives with the Store batch primitives.
 */
function transitionCampaign_(campaignId, allowedFrom, to, patch) {
  const current = findRow_('Campaigns', campaignId);
  if (!current) throw new Error('No such campaign: ' + campaignId);
  if (allowedFrom.indexOf(current.status) === -1) {
    throw new Error('Campaign ' + campaignId + ' is ' + current.status + ' — this step needs it to be '
      + allowedFrom.join(' or '));
  }
  updateRow_('Campaigns', campaignId, Object.assign({}, patch || {}, { status: to }));
  return current.status;
}

/**
 * '' means auto-space: the scheduler spreads the day's cap evenly across the
 * send window with jitter, which is what a real campaign should almost always
 * do. An explicit interval overrides that with a fixed gap — useful for a
 * controlled test ("two mails, five minutes apart") and for small, deliberate
 * sends. Floored at 1: zero or negative would collapse the whole campaign into
 * a single instant, which is exactly the burst the pacing exists to prevent.
 */
function normalizeInterval_(value) {
  if (value === '' || value === null || value === undefined) return '';
  const n = Math.floor(Number(value));
  if (!isFinite(n) || n < 1) throw new Error('Send interval must be a whole number of minutes, at least 1');
  return n;
}

/** The sending hours an admin chose for one campaign, as stored text. Nothing chosen means the standard hours. */
function normalizeSendWindow_(value) {
  const standard = SEND_WINDOW.startHour + ':00-' + SEND_WINDOW.endHour + ':00';
  if (value === '' || value === null || value === undefined) return standard;
  const text = sendWindowText_(value);
  if (!text) throw new Error('Sending hours must be whole hours on one day, with the end after the start (for example 9 to 17)');
  return text;
}

/** A checkbox value from the page → a real boolean, falling back when the page did not send one. */
function trackingFlag_(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback === true || String(fallback).toLowerCase() === 'true';
  return value === true || String(value).toLowerCase() === 'true';
}

/** input: { name, subject, bodySource, senderPool: [email,...], tzMode: 'sender'|'recipient', trackOpens, trackClicks } */
function createCampaign(input) {
  return createCampaign_(input, requireAdmin_());
}

/** The same, for a caller that has already been checked (the automatic flow, which members use too). */
function createCampaign_(input, admin) {
  if (!input.name || !input.subject || !input.bodySource) {
    throw new Error('name, subject, and bodySource are required');
  }
  const id = newCampaignId_();
  // Waiving a content rule is an admin's call. Checked here as well as where members' input is reset, so no
  // route into this function can carry a member's waiver through.
  const overrides = roleOf_(admin) === 'admin' ? cleanPreflightOverrides_(input.preflightOverrides) : [];
  const campaign = {
    id: id,
    name: input.name,
    status: 'draft',
    subject: input.subject,
    preheader: input.preheader || '',
    body_source: input.bodySource,
    sender_pool: (input.senderPool || []).join(','),
    tz_mode: input.tzMode === 'recipient' ? 'recipient' : 'sender',
    // custom hours are an admin's call, like the interval and skipping the checks
    send_window: normalizeSendWindow_(roleOf_(admin) === 'admin' ? input.sendWindow : ''),
    interval_minutes: normalizeInterval_(input.intervalMinutes),
    track_opens: trackingFlag_(input.trackOpens, TRACK_OPENS),
    track_clicks: trackingFlag_(input.trackClicks, TRACK_CLICKS),
    skip_first_pixel: trackingFlag_(input.skipFirstPixel, false),
    request_ref: String(input.requestRef || ''),
    skip_checks: input.skipChecks ? '1' : '',
    preflight_overrides: overrides.join(','),
    created_by: admin,
    created_at: new Date(),
    exec_approved_by: '',
    exec_approved_at: '',
    seed_passed_at: '',
    canary_released_at: '',
    projected_completion: '',
  };
  appendRow_('Campaigns', campaign);
  logEvent_(admin, 'config_change', { campaignId: id, detail: { action: 'create' } });
  if (overrides.length) logEvent_(admin, 'config_change', { campaignId: id, detail: { action: 'preflight_override', checks: overrides } });
  return id;
}

/** Draft-only edit — a campaign past 'draft' must be cloned, not mutated, to protect the audit trail. */
function saveCampaignDraft(campaignId, input) {
  const admin = requireAdmin_();
  const existing = findRow_('Campaigns', campaignId);
  if (!existing) throw new Error('No such campaign: ' + campaignId);
  if (existing.status !== 'draft') {
    throw new Error('Only draft campaigns can be edited in place (status is ' + existing.status + ')');
  }
  const patch = {
    name: input.name,
    subject: input.subject,
    preheader: input.preheader || '',
    body_source: input.bodySource,
    sender_pool: (input.senderPool || []).join(','),
    tz_mode: input.tzMode === 'recipient' ? 'recipient' : 'sender',
    interval_minutes: normalizeInterval_(input.intervalMinutes),
    send_window: input.sendWindow ? normalizeSendWindow_(input.sendWindow) : (existing.send_window || normalizeSendWindow_('')),
    track_opens: trackingFlag_(input.trackOpens, existing.track_opens === '' ? TRACK_OPENS : existing.track_opens),
    track_clicks: trackingFlag_(input.trackClicks, existing.track_clicks === '' ? TRACK_CLICKS : existing.track_clicks),
    skip_first_pixel: trackingFlag_(input.skipFirstPixel, existing.skip_first_pixel === '' ? false : existing.skip_first_pixel),
    // Editing invalidates any prior seed pass — must re-seed before launch —
    // AND any prior sender approval. The gateway lets a sender approve a draft,
    // so without this an exec could approve version 1, an operator could then
    // rewrite the body, and the launch gate would still honour the stale
    // approval for content the exec never saw.
    seed_passed_at: '',
    exec_approved_by: '',
    exec_approved_at: '',
  };
  updateRow_('Campaigns', campaignId, patch);
  logEvent_(admin, 'config_change', { campaignId: campaignId, detail: { action: 'edit_draft' } });
  return getCampaign(campaignId);
}

function getCampaign(campaignId) {
  requireAdmin_();
  const c = findRow_('Campaigns', campaignId);
  if (!c) throw new Error('No such campaign: ' + campaignId);
  return c;
}

/**
 * Everything the console needs to render the readiness checklist, in one call.
 * The point is that a blocked step should say *why* it is blocked — the
 * earlier UI only greyed buttons out, which is indistinguishable from broken.
 *
 * Advisory in nature only: every gate here is separately and authoritatively
 * enforced by assertLaunchGatesClear_ at launch time. This never decides
 * anything, it only explains.
 */
function getCampaignReadiness(campaignId) {
  requireAdmin_();
  if (!campaignId) return { exists: false };
  const c = findRow_('Campaigns', campaignId);
  if (!c) return { exists: false };

  const recipients = readRows_('Recipients', function (r) { return r.campaign_id === campaignId; });
  const preflight = runPreflight_(c);
  const seedAgeHours = c.seed_passed_at
    ? (new Date() - new Date(c.seed_passed_at)) / 3600000
    : null;
  const seedFresh = seedAgeHours !== null && seedAgeHours <= GOVERNANCE.seedSendMaxAgeHours;
  const approval = execApprovalStatus_(c);

  return {
    exists: true,
    id: c.id,
    name: c.name,
    status: c.status,
    steps: [
      { key: 'saved', done: true, label: 'Draft saved' },
      { key: 'preflight', done: preflight.ok, label: 'Preflight passing',
        hint: preflight.ok ? '' : preflight.checks.filter(function (x) { return !x.ok && x.blocking !== false; })
          .map(function (x) { return x.name; }).join(', ') },
      { key: 'seed', done: seedFresh, label: 'Test send confirmed',
        hint: !c.seed_passed_at ? 'no seed pass recorded'
          : (seedFresh ? Math.round(seedAgeHours) + 'h ago' : 'expired — re-send and confirm again') },
      { key: 'recipients', done: recipients.length > 0, label: 'Recipients imported',
        hint: recipients.length + ' imported' },
      { key: 'approved', done: approval.ok, label: 'Sender approved',
        hint: approval.ok
          ? (approval.via === 'blanket'
            ? 'covered by their standing approval'
            : 'approved by ' + approval.approvedBy)
          : approval.reason },
    ],
    canLaunch: preflight.ok && seedFresh && recipients.length > 0 && approval.ok,
    recipientCount: recipients.length,
  };
}

function listCampaigns() {
  requireAdmin_();
  // Throwaway rows created by admin/TestSend.gs are campaigns only as an
  // implementation detail — reusing the campaign machinery is what makes a
  // test exercise the real send path. They are not outreach and must never
  // appear alongside it, or the list fills with noise within a day.
  return readRows_('Campaigns', function (c) { return c.status !== TEST_CAMPAIGN_STATUS; })
    .sort(function (a, b) {
      return new Date(b.created_at) - new Date(a.created_at);
    });
}

/**
 * Renders the campaign body against a sample recipient (admin-supplied
 * overrides layered on defaults) using the one shared Renderer — exactly the
 * same render_() call the seed send and the live send will make.
 */
function previewCampaign(campaignId, sampleOverrides) {
  requireAdmin_();
  return previewCampaign_(getCampaign(campaignId), sampleOverrides);
}
/** Same preview from an already-loaded campaign, with no sign-in needed (the background flow renders previews too). */
function previewCampaign_(campaign, sampleOverrides) {
  const sample = Object.assign({
    first_name: 'Sam',
    last_name: 'Prospect',
    company: 'Example Corp',
    title: 'VP Engineering',
    custom: {},
  }, sampleOverrides || {});

  const tokensInBody = extractMergeTokens_(campaign.subject + ' ' + campaign.body_source);
  // {{unsubscribe}} is supplied by the sending agent at send time; preview has
  // no agent, so it derives the same address from the campaign's sender pool.
  const extras = previewExtrasForSenderPool_(campaign.sender_pool);

  try {
    const rendered = render_(campaign.body_source, sample, extras, { preheader: campaign.preheader });
    return {
      ok: true,
      // Subject is plain text — escaping would show the recipient a literal &amp;
      subject: applyMerge_(campaign.subject, mergeDataForRecipient_(sample, extras), { escape: false }),
      preheader: rendered.preheader,
      html: rendered.html,
      text: rendered.text,
      bytes: rendered.bytes,
      maxBytes: MAX_HTML_BYTES,
      tokensInBody: tokensInBody,
    };
  } catch (e) {
    return { ok: false, error: e.message, tokensInBody: tokensInBody };
  }
}

/**
 * Queues a seed send: one Queue row per configured seed mailbox, due
 * immediately, assigned to the first sender in the campaign's pool. Actual
 * delivery happens once a Stage 4 sender agent polls and picks these up —
 * queuing here just makes the campaign's seed request visible and auditable.
 */
function enqueueSeedSend(campaignId) {
  const admin = requireAdmin_();
  enqueueSeedSend_(campaignId, admin, false);
}
/**
 * Queues the test emails. allSenders=false is the manual flow (the first sender only,
 * as always); true sends from EVERY sender in the pool, which the automatic flow needs:
 * each person's own account has to be proven to work, not just the first one's.
 * Returns the run tag that identifies this batch of test rows.
 */
/** The gap between one sender's consecutive test emails: 45–135 seconds, so five mailboxes take about six minutes. */
const SEED_GAP_MIN_MS = 45 * 1000;
const SEED_GAP_MAX_MS = 135 * 1000;

function enqueueSeedSend_(campaignId, actor, allSenders) {
  const campaign = getCampaign_noAuth_(campaignId);
  const senderPool = (campaign.sender_pool || '').split(',').filter(Boolean);
  if (senderPool.length === 0) throw new Error('Campaign has no sender assigned yet');
  if (SEED_MAILBOXES.length === 0) throw new Error('SEED_MAILBOXES is empty — configure the seed matrix first');
  // Checked against the columns the campaign's own people have: the fixed sample person has no custom columns, so an
  // email using one ({{city}}) could never get as far as its test email.
  const preview = previewCampaign_(campaign, preflightSample_(readRows_('Recipients', function (r) { return r.campaign_id === campaignId; })));
  if (!preview.ok) throw new Error('Cannot seed-send: ' + preview.error);
  // Re-seeding after a body edit is the normal workflow, so the row id has to
  // be unique per run: a stable id would collide on the second seed, and
  // findRow_('Queue', id) then throws "Duplicate primary key" when the agent
  // reports the send — breaking reporting for every subsequent seed.
  const runTag = Utilities.getUuid().split('-')[0];
  const senders = allSenders ? senderPool : [senderPool[0]];
  const rows = [];
  const start = Date.now();
  senders.forEach(function (sender, si) {
    // Spread each sender's test emails over a few minutes instead of firing them all in one burst — a burst of
    // identical mail to a dozen inboxes in the same second is exactly what a spam filter reads as a blast.
    let offsetMs = 0;
    SEED_MAILBOXES.forEach(function (seedEmail, i) {
      const id = campaignId + '-seed-' + runTag + '-' + si + '-' + i;
      if (i > 0) offsetMs += SEED_GAP_MIN_MS + Math.floor(Math.random() * (SEED_GAP_MAX_MS - SEED_GAP_MIN_MS));
      rows.push({
        id: id, campaign_id: campaignId, recipient_id: SEED_PREFIX + seedEmail, sender_email: sender,
        due_at_utc: new Date(start + offsetMs), status: 'pending', attempts: 0, idempotency_key: id,
        sent_message_id: '', sent_at: '', error: '',
      });
    });
  });
  appendRows_('Queue', rows);
  logEvent_(actor, 'admin_action', { campaignId: campaignId, detail: { action: 'enqueue_seed_send', count: rows.length, runTag: runTag } });
  return runTag;
}

/**
 * Admin confirms, after visually checking all seed mailboxes, that rendering
 * looked correct everywhere. This is the manual half of the seed gate —
 * README hard rule requires a seed pass within 24h before a campaign can launch.
 */
function markSeedPassed(campaignId) {
  const admin = requireAdmin_();
  markSeedPassed_(campaignId, admin, [CAMPAIGN_STATUS.draft, CAMPAIGN_STATUS.preflight_passed]);
}
function markSeedPassed_(campaignId, actor, allowedFrom) {
  // Only a campaign still being prepared can "pass the seed". Unguarded, this
  // dragged a running, paused or halted campaign back to preflight_passed.
  transitionCampaign_(campaignId, allowedFrom, CAMPAIGN_STATUS.preflight_passed, { seed_passed_at: new Date() });
  logEvent_(actor, 'admin_action', { campaignId: campaignId, detail: { action: 'mark_seed_passed' } });
}

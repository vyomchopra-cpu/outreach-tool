/**
 * The automatic flow: choose senders, choose a list, add content, press Send —
 * and the campaign carries itself from there.
 *
 *   awaiting_approval  every sender must agree (shared/Approval.gs). New senders are
 *                      invited by email; a sender who reviews each campaign sees it
 *                      in their own dashboard.
 *   seeding            a test email goes out from EACH sender to our own mailboxes.
 *   canary_wait        the first few real sends (one per sender at least) go out,
 *                      then a soak period.
 *   releasing          the rest are scheduled — claimed first, so two runs cannot both do it.
 *   running            the agents send, inside 09:00-17:00 in the sender's time zone,
 *                      under each sender's daily cap.
 *   completed
 *
 * `advanceCampaigns_` is a time-driven trigger. It runs as the console's owner with
 * no signed-in user, so it calls only the internal `_` functions (never
 * requireAdmin_), and whoever pressed Send is recorded on the campaign
 * (auto_started_by) because the trigger has no user of its own. It only ever MOVES
 * STATE: sending still happens in each sender's agent, which re-checks the window,
 * the cap and the kill switch on every message.
 *
 * What it will not do: release the rest of a list on a guess. With bounce
 * detection off (it needs the Gmail API) the first few sends cannot be observed for
 * bounces, so release is automatic only if the list was verified safe (Reoon) —
 * otherwise it waits and says so, for a person to press release.
 */
const AUTO_ACTOR = 'system:auto-advance';
const AUTO_SOAK_MINUTES = 60;
const AUTO_SAFE_PCT_REQUIRED = 95;
const AUTO_SEED_WAIT_MINUTES = 30; // the senders' apps check in about every 5 minutes; past this, say so
const AUTO_LEASE_SECONDS = 240;
const AUTO_INVITE_DAYS = 14;
/**
 * A function, not a constant, on purpose: Apps Script runs each file's top-level code in
 * file-path order, and this file (AutoCampaign.gs) runs BEFORE shared/Config.gs, so a
 * top-level `[CAMPAIGN_STATUS.x, ...]` fails on load with "Cannot access before
 * initialization" and takes the whole project down. Anything that reads another file's
 * constant must do it inside a function, which runs after every file has loaded.
 */
function autoActiveStatuses_() {
  return [
    CAMPAIGN_STATUS.awaiting_approval, CAMPAIGN_STATUS.seeding, CAMPAIGN_STATUS.preflight_passed,
    CAMPAIGN_STATUS.canary_wait, CAMPAIGN_STATUS.releasing, CAMPAIGN_STATUS.running,
  ];
}
const AUTO_STEPS = ['Approval', 'Test email', 'First sends', 'Sending', 'Done'];
const AUTO_STEPS_NO_CHECKS = ['Approval', 'Sending', 'Done'];

/**
 * Whether whoever pressed Send chose to skip the test email and the first-five check
 * (Campaigns.skip_checks). The value round-trips through a Sheet cell, so it can come
 * back as the number 1 or the string "TRUE" rather than what was written.
 */
function skipsChecks_(campaign) {
  const v = campaign && campaign.skip_checks;
  return v === true || ['1', 'TRUE', 'YES'].indexOf(String(v === undefined || v === null ? '' : v).toUpperCase()) !== -1;
}

function istLabel_(date) {
  return formatInZoneViaUtilities_(new Date(date), 'Asia/Kolkata').replace('T', ' ').slice(5, 16) + ' IST';
}

// ───────────────────────────── estimate ─────────────────────────────

/**
 * How long a list will take across the chosen senders, using the same cap ramp and
 * slot arithmetic the scheduler uses. Shown BEFORE anyone presses Send, so the
 * answer to "why isn't it all going out today" is never a surprise.
 */
function estimateForSelection(listId, senderEmails) {
  requireListAccess_(listId);
  return estimateForSelection_(listId, senderEmails);
}

function estimateForSelection_(listId, senderEmails) {
  const pool = (senderEmails || []).filter(Boolean);
  if (pool.length === 0) throw new Error('Choose at least one sender');
  const members = readRows_('ListMembers', function (m) { return m.list_id === listId; });
  const counts = {};
  pool.forEach(function (e) { counts[e] = 0; });
  members.forEach(function (m) { counts[stickySenderForEmail_(m.email, pool)]++; });
  const rows = {};
  readRows_('Senders').forEach(function (s) { rows[s.email] = s; });
  const windowMinutes = (SEND_WINDOW.endHour - SEND_WINDOW.startHour) * 60;
  const perSender = pool.map(function (email) {
    // A sender who has not onboarded yet starts their ramp when they do — approximate with "today".
    const row = rows[email] || { ramp_start_date: new Date(), daily_cap_override: '' };
    const n = counts[email];
    const days = n > 0 ? scheduleSlotForIndex_(n - 1, makeCapLookup_(row, null, windowMinutes)).dayOffset + 1 : 0;
    return { email: email, people: n, businessDays: days, onboarded: !!rows[email] };
  });
  return {
    people: members.length,
    perSender: perSender,
    businessDays: perSender.reduce(function (m, p) { return Math.max(m, p.businessDays); }, 0),
  };
}

/**
 * Renders content that has not been saved as a campaign yet — the Send screen's preview.
 * Same render path as a real send (previewCampaign_), against sample values.
 */
function previewDraftContent(input) {
  requireMember_();
  const body = input.bodyMode === 'simple' ? withComplianceFooter_(sanitizeSimpleHtml_(input.bodySource)) : String(input.bodySource || '');
  return previewCampaign_({
    subject: String(input.subject || ''), preheader: String(input.preheader || ''),
    body_source: body, sender_pool: (input.senderPool || []).filter(Boolean).join(','),
  }, {});
}

// ───────────────────────────── self-serve rules ─────────────────────────────

/** How many campaigns one member may have in flight at once. A flood of requests to execs is not something a form should allow. */
const MEMBER_MAX_ACTIVE_CAMPAIGNS = 3;

/**
 * What a member may NOT do that an admin may, enforced here and not in the page:
 *   - send as someone who is not set up to send (inviting new senders is an admin's job);
 *   - use anyone else's campaign request;
 *   - have more than a few campaigns running at once;
 *   - change the send clock or the gap between sends (those knobs only exist to be turned the wrong way).
 * Returns the input to carry on with, with those knobs reset.
 */
function assertMemberMaySend_(actor, pool, input) {
  const now = new Date();
  const rows = {};
  readRows_('Senders').forEach(function (s) { rows[s.email] = s; });
  pool.forEach(function (email) {
    if (!senderState_(rows[email], now).canSend) {
      throw new Error(email.split('@')[0] + ' isn\'t set up to send yet — ask an admin to invite them first.');
    }
  });
  const ref = String(input.requestRef || '');
  if (ref && String(ref.split('|')[1] || '').toLowerCase() !== actor) throw new Error('That request isn\'t yours.');
  const live = autoActiveStatuses_();
  const running = readRows_('Campaigns', function (c) { return ownsCampaign_(actor, 'member', c) && live.indexOf(c.status) !== -1; }).length;
  if (running >= MEMBER_MAX_ACTIVE_CAMPAIGNS) {
    throw new Error('You already have ' + running + ' campaigns running. Wait for one to finish (or stop it) before starting another.');
  }
  // Skipping the test email and the first-five check is an admin's call: a member's campaign always gets both.
  // So is waiving a content rule (the opt-out line, the one-link limit), and so are a campaign's own sending hours and pace.
  return Object.assign({}, input, { intervalMinutes: '', sendWindow: '', tzMode: 'sender', skipChecks: false, preflightOverrides: [] });
}

// ───────────────────────────── start ─────────────────────────────

/**
 * Creates the campaign, adds the saved list, runs preflight, asks each sender for
 * their approval, and hands the campaign to the advancer.
 *
 * input: { name, subject, preheader, bodySource, senderPool: [email], listId,
 *          tzMode?, intervalMinutes?, trackOpens?, trackClicks?, skipFirstPixel?, requestRef? }
 *
 * If preflight has blocking problems nothing is started: the draft is left for
 * fixing and the problems are returned. No email goes to anyone, and no approval
 * is requested, until the content is fit to send.
 */
function startAutoCampaign(input) {
  const actor = requireMember_();
  const role = callerRole_();
  const pool = (input.senderPool || []).filter(Boolean);
  if (pool.length === 0) throw new Error('Choose at least one sender');
  if (!input.listId) throw new Error('Choose a list');
  const listRow = findRow_('Lists', input.listId);
  assertOwnsList_(actor, role, listRow);
  if (role === 'member') input = assertMemberMaySend_(actor, pool, input);
  // A follow-up list carries its own rules (same senders, a fresh reply check, nobody who has replied since): refuse before anything is created.
  const followProblems = followUpProblems_(listRow, pool, actor, role, new Date());
  if (followProblems.length) throw new Error(followProblems[0]);

  // A list whose addresses are meant to be checked must have been checked. Done BEFORE anything is created, so a
  // refusal leaves no half-made campaign behind. (Checking is switched on by adding the Reoon key.)
  const summary = listSummary_(input.listId);
  if (summary.verificationOn && summary.unverified > 0) {
    throw new Error('Check this list\'s addresses first — ' + summary.unverified + ' haven\'t been checked yet, and bad ones would bounce.');
  }
  if (summary.sendable <= 0) throw new Error('Nobody on this list can be emailed (they have all opted out or look risky).');
  // An attachment that cannot be sent (wrong kind of file, too big) is refused here too, before anything is created.
  const attachmentProblem = attachmentInputProblem_(input.attachment);
  if (attachmentProblem) throw new Error(attachmentProblem);
  // The simple editor hands over rich text; reduce it to a safe subset and make sure the opt-out line is there.
  if (input.bodyMode === 'simple') input = Object.assign({}, input, { bodySource: withComplianceFooter_(sanitizeSimpleHtml_(input.bodySource)) });

  const campaignId = createCampaign_(input, actor);
  if (input.attachment) saveAttachment_(campaignId, input.attachment, actor);
  const attached = attachListToCampaign_(input.listId, campaignId, actor);
  if (attached.added === 0) {
    throw new Error('Nobody could be added from that list (' + attached.skippedLines.concat([attached.alreadyOnCampaign + ' already on it',
      attached.missingTimezone + ' without a time zone']).join(', ') + '). Draft ' + campaignId + ' was left empty.');
  }
  // A member's campaign never rides a sender's standing "blanket" approval: each sender must read and approve it.
  const patch = { list_id: input.listId, approval_policy: role === 'member' ? 'each' : '' };
  if (listRow && listRow.followup_of) {
    Object.assign(patch, { followup_of: listRow.followup_of, followup_segment: listRow.followup_segment,
      reply_check_by: listRow.reply_check_by, reply_check_at: listRow.reply_check_at, reply_check_note: listRow.reply_check_note });
  }
  updateRow_('Campaigns', campaignId, patch);

  const campaign = getCampaign_noAuth_(campaignId);
  const preflight = runPreflight_(campaign);
  const blocking = preflight.checks.filter(function (c) { return c.ok === false && c.blocking !== false; });
  if (blocking.length) {
    return { started: false, campaignId: campaignId, added: attached.added,
      problems: blocking.map(function (c) { return { check: c.name, detail: c.detail || '' }; }) };
  }

  const approvals = requestApprovals_(campaign, actor);
  transitionCampaign_(campaignId, [CAMPAIGN_STATUS.draft], CAMPAIGN_STATUS.awaiting_approval, {
    auto_mode: '1', auto_started_by: actor, auto_started_at: new Date(), list_id: input.listId, auto_note: 'Waiting for approval',
  });
  let advancerInstalled = true;
  try { setupAutoAdvance_(); } catch (e) { advancerInstalled = false; }
  logEvent_(actor, 'admin_action', { campaignId: campaignId, detail: { action: 'start_auto', senders: pool, added: attached.added } });
  return { started: true, campaignId: campaignId, added: attached.added, approvals: approvals,
    advancerInstalled: advancerInstalled, estimate: estimateForSelection_(input.listId, pool),
    previouslyEmailed: attached.previouslyEmailed, skippedLines: attached.skippedLines, risky: attached.risky,
    missingTimezone: attached.missingTimezone };
}

function agentDashboardUrl_(email) {
  const internal = String(email || '').toLowerCase().endsWith('@' + REPLY_TO_DOMAIN);
  return internal ? domainScopedUrl_(AGENT_WEBAPP_URL) : AGENT_WEBAPP_URL;
}

/**
 * For each sender who has not agreed yet, do the one thing that gets them there:
 *   - the operator is the sender: their click on Send is their consent, recorded as such;
 *   - the sender cannot send yet (never onboarded, or their window ended): ask them
 *     through the normal approval request and email the invite — reusing a request
 *     that is already waiting, since a new one would cancel the link they were sent;
 *   - the sender can send and reviews each campaign: email them that one is waiting.
 * Anything that cannot be done is returned, never swallowed.
 */
function requestApprovals_(campaign, actor) {
  const state = approvalStateFromData_(campaign, approvalInputsFor_(campaign));
  const out = [];
  state.perSender.forEach(function (p) {
    if (p.state === 'approved') { out.push({ email: p.email, action: 'already approved' }); return; }
    if (p.email === actor) {
      if (p.state === 'waiting') {
        recordCampaignApproval_(campaign.id, p.email, 'approved', actor);
        out.push({ email: p.email, action: 'you are the sender — your Send is your approval' });
      } else {
        out.push({ email: p.email, action: 'blocked', detail: 'you cannot send as yourself yet: ' + p.detail });
      }
      return;
    }
    if (p.state === 'unavailable') {
      const pending = readRows_('Delegations', function (d) { return d.delegator_email === p.email && d.status === 'pending'; })[0];
      try {
        const id = pending ? pending.id : requestDelegation(p.email, AUTO_INVITE_DAYS, 'Campaign: ' + campaign.name).id;
        if (!pending) emailDelegationInvite(id, true);
        out.push({ email: p.email, action: pending ? 'invite already waiting' : 'invited' });
      } catch (e) {
        out.push({ email: p.email, action: 'blocked', detail: String(e.message || e).replace(/^Error:\s*/, '') });
      }
      return;
    }
    // can send, reviews each campaign
    try {
      MailApp.sendEmail({
        to: p.email, replyTo: actor, name: 'MIS Outreach',
        subject: 'A campaign is waiting for your approval: ' + campaign.name,
        body: 'Hi,\n\n' + actor + ' has set up a campaign that would go out under your name, and it will not send until you approve it.\n\n'
          + 'Open your page to read exactly what would be sent, and to approve or reject it:\n' + agentDashboardUrl_(p.email) + '\n\n'
          + 'Nothing goes out without your approval, and you can stop it any time from the same page.',
      });
      out.push({ email: p.email, action: 'asked to review' });
    } catch (e) {
      out.push({ email: p.email, action: 'blocked', detail: 'could not email them: ' + String(e.message || e) });
    }
  });
  return out;
}

/** Stops a campaign that the advancer is carrying. Sends already queued wait (a paused campaign hands out no jobs). */
function stopAutoCampaign(campaignId) {
  const actor = requireMember_();
  assertOwnsCampaign_(actor, callerRole_(), getCampaign_noAuth_(campaignId));
  transitionCampaign_(campaignId, autoActiveStatuses_(), CAMPAIGN_STATUS.paused, { auto_note: 'Stopped by ' + actor });
  logEvent_(actor, 'halt', { campaignId: campaignId, detail: { action: 'stop_auto' } });
}

// ───────────────────────────── the advancer ─────────────────────────────

function setupAutoAdvance_() {
  const exists = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'advanceCampaigns_'; });
  if (!exists) ScriptApp.newTrigger('advanceCampaigns_').timeBased().everyMinutes(5).create();
  return !exists;
}

/** For a button: installs the background trigger if it is not there. */
function installAutoAdvance() {
  requireAdmin_();
  return { installedNow: setupAutoAdvance_() };
}

function noteAuto_(campaign, text, alertSeverity) {
  if (campaign.auto_note === text) return; // same news — do not repeat it, and never repeat an alert
  updateRow_('Campaigns', campaign.id, { auto_note: text });
  campaign.auto_note = text;
  if (alertSeverity) {
    notifyChat_({ severity: alertSeverity, summary: 'Campaign "' + campaign.name + '": ' + text,
      detail: 'Campaign ' + campaign.id + ' started by ' + campaign.auto_started_by, detector: 'auto-campaign' });
  }
}

/**
 * The trigger entry point: move campaigns along, then look for problems. The check for problems
 * runs even when no campaign is active — a stuck sender or a stopped switch matters either way.
 */
function advanceCampaigns_() {
  const parts = [advanceActiveCampaigns_()];
  try {
    const i = runIssueCheck_(new Date());
    parts.push('issues: ' + i.opened + ' opened, ' + i.resolved + ' resolved');
  } catch (e) {
    console.log('issue check failed: ' + e.message);
  }
  return parts.join('; ');
}

function advanceActiveCampaigns_() {
  const active = readRows_('Campaigns', function (c) {
    return c.auto_mode && autoActiveStatuses_().indexOf(c.status) !== -1;
  });
  if (active.length === 0) return 'nothing to advance';
  // A lease, not LockService: updateRow_ takes the script lock and it is not re-entrant, so wrapping a whole run in it would deadlock.
  const cache = CacheService.getScriptCache();
  if (cache.get('advancer-lease')) return 'another run is active';
  cache.put('advancer-lease', '1', AUTO_LEASE_SECONDS);
  const results = [];
  try {
    const killed = isKillSwitchOn_();
    active.forEach(function (campaign) {
      try {
        results.push(campaign.id + ': ' + (advanceCampaign_(campaign, new Date(), killed) || 'no change'));
      } catch (e) {
        noteAuto_(campaign, 'Needs attention: ' + String(e.message || e).replace(/^Error:\s*/, ''), 'warn');
        results.push(campaign.id + ': error');
      }
    });
  } finally {
    cache.remove('advancer-lease');
  }
  return results.join('; ');
}

function seedRowsFor_(campaign) {
  const prefix = campaign.id + '-seed-' + campaign.seed_run_tag + '-';
  return readRows_('Queue', function (q) { return String(q.id).indexOf(prefix) === 0; });
}

function prospectRowsFor_(campaignId) {
  return readRows_('Queue', function (q) { return q.campaign_id === campaignId && isProspectQueueRow_(q); });
}

/**
 * Whether the first sends look healthy enough to release the rest.
 * human:true means "this cannot be decided automatically — a person must".
 */
function canaryHealth_(campaign) {
  const pool = String(campaign.sender_pool || '').split(',').filter(Boolean);
  const senders = {};
  readRows_('Senders').forEach(function (s) { senders[s.email] = s; });
  const recipients = readRows_('Recipients', function (r) { return r.campaign_id === campaign.id; });
  const signalsOn = pool.every(function (e) { return senders[e] && senders[e].capabilities && senders[e].capabilities.signals === true; });
  // "No bounces" only means something if a bounce to these emails could have been matched to them.
  const firstSends = prospectRowsFor_(campaign.id).filter(function (q) { return q.status === 'sent'; });
  if (signalsOn && firstSends.length > 0 && traceableShare_(firstSends) === 1) {
    const bounced = recipients.filter(function (r) { return r.status === 'bounced'; }).length;
    return bounced === 0 ? { ok: true, reason: 'no bounces among the first sends' }
      : { ok: false, human: false, reason: bounced + ' of the first sends bounced' };
  }
  const safe = recipients.filter(function (r) { return r.verify_status === 'safe' || r.verify_status === 'valid'; }).length;
  const pct = recipients.length ? (safe / recipients.length) * 100 : 0;
  if (pct >= AUTO_SAFE_PCT_REQUIRED) return { ok: true, reason: Math.round(pct) + '% of the list verified safe' };
  return { ok: false, human: true,
    reason: 'bounces cannot be detected here and only ' + Math.round(pct) + '% of the list is verified safe — a person needs to release the rest' };
}

/** One campaign, one step. Returns what it did ('' for nothing). `now` is a parameter so tests can move time. */
function advanceCampaign_(campaign, now, killed) {
  const id = campaign.id;
  if (killed) { noteAuto_(campaign, 'Paused: the kill switch is on'); return 'held (kill switch)'; }
  const pool = String(campaign.sender_pool || '').split(',').filter(Boolean);

  if (campaign.status === CAMPAIGN_STATUS.awaiting_approval) {
    const state = approvalStateFromData_(campaign, approvalInputsFor_(campaign), now);
    const rejected = state.perSender.filter(function (p) { return p.state === 'rejected'; });
    if (rejected.length) { noteAuto_(campaign, rejected[0].email + ' rejected this campaign'); return 'rejected'; }
    if (!state.ok) { noteAuto_(campaign, 'Waiting for approval: ' + state.reason); return 'waiting for approval'; }
    // Approved — but the seed needs each sender's app to be alive to deliver it.
    const rows = {};
    readRows_('Senders').forEach(function (s) { rows[s.email] = s; });
    const stale = pool.filter(function (e) { return senderState_(rows[e], now).stale; });
    if (stale.length) { noteAuto_(campaign, 'Approved. Waiting for ' + stale.join(', ') + '\'s sender app to check in'); return 'waiting for sender app'; }
    if (skipsChecks_(campaign)) {
      // No test email, no first five, no soak: everyone is scheduled now. Approval (just checked) and preflight
      // still hold, and each sender's app still applies the window, the daily cap and the kill switch per message.
      const preflight = runPreflight_(campaign);
      if (!preflight.ok) {
        throw new Error('Preflight failing: ' + preflight.checks.filter(function (c) { return !c.ok && c.blocking !== false; }).map(function (c) { return c.name; }).join(', '));
      }
      transitionCampaign_(id, [CAMPAIGN_STATUS.awaiting_approval], CAMPAIGN_STATUS.releasing,
        { auto_note: 'Approved — test email and first-five check skipped, scheduling everyone' });
      releaseCanary_(id, AUTO_ACTOR);
      return 'released without checks';
    }
    const runTag = enqueueSeedSend_(id, AUTO_ACTOR, true);
    transitionCampaign_(id, [CAMPAIGN_STATUS.awaiting_approval], CAMPAIGN_STATUS.seeding,
      { seed_run_tag: runTag, auto_note: 'Test emails queued for ' + pool.length + ' sender(s) — they go out when each sender\'s app next checks in' });
    return 'seeding started';
  }

  if (campaign.status === CAMPAIGN_STATUS.seeding) {
    const rows = seedRowsFor_(campaign);
    if (rows.length === 0) throw new Error('the test emails could not be found');
    const failed = rows.filter(function (q) { return q.status === 'failed'; });
    if (failed.length) {
      transitionCampaign_(id, [CAMPAIGN_STATUS.seeding], CAMPAIGN_STATUS.paused);
      noteAuto_(campaign, 'Stopped: a test email failed (' + failed[0].sender_email + ': ' + (failed[0].error || 'unknown error') + ')', 'critical');
      return 'seed failed';
    }
    if (rows.every(function (q) { return q.status === 'sent'; })) {
      markSeedPassed_(id, AUTO_ACTOR, [CAMPAIGN_STATUS.seeding]);
      campaign.status = CAMPAIGN_STATUS.preflight_passed;
      launchCanary_(id, AUTO_ACTOR, CAMPAIGN_STATUS.canary_wait);
      noteAuto_(campaign, 'First sends scheduled — checking them before the rest go out');
      return 'canary launched';
    }
    const waitedMin = (now - new Date(campaign.auto_started_at)) / 60000;
    if (waitedMin > AUTO_SEED_WAIT_MINUTES) {
      noteAuto_(campaign, 'Test emails still not sent after ' + Math.round(waitedMin) + ' minutes — is each sender\'s app running?', 'warn');
    }
    return 'waiting for test emails';
  }

  // Approved and tested, but launch was refused (preflight changed, seed went stale…): try again.
  if (campaign.status === CAMPAIGN_STATUS.preflight_passed) {
    launchCanary_(id, AUTO_ACTOR, CAMPAIGN_STATUS.canary_wait);
    return 'canary launched';
  }

  if (campaign.status === CAMPAIGN_STATUS.canary_wait) {
    const rows = prospectRowsFor_(id);
    const failed = rows.filter(function (q) { return q.status === 'failed'; });
    if (failed.length) {
      transitionCampaign_(id, [CAMPAIGN_STATUS.canary_wait], CAMPAIGN_STATUS.paused);
      noteAuto_(campaign, 'Stopped: a first send failed (' + failed[0].error + ')', 'critical');
      return 'canary failed';
    }
    const waiting = rows.filter(function (q) { return q.status !== 'sent'; });
    if (waiting.length) { noteAuto_(campaign, waiting.length + ' of the first ' + rows.length + ' still to send'); return 'waiting for first sends'; }
    const lastSent = rows.reduce(function (m, q) { const t = new Date(q.sent_at).getTime(); return t > m ? t : m; }, 0);
    const soakEnd = new Date(lastSent + AUTO_SOAK_MINUTES * 60000);
    if (now < soakEnd) { noteAuto_(campaign, 'First sends out. Checking until ' + istLabel_(soakEnd)); return 'soaking'; }
    const health = canaryHealth_(campaign);
    if (!health.ok) {
      noteAuto_(campaign, health.human ? 'Needs a person: ' + health.reason : 'Held: ' + health.reason, health.human ? 'warn' : 'critical');
      return 'held';
    }
    transitionCampaign_(id, [CAMPAIGN_STATUS.canary_wait], CAMPAIGN_STATUS.releasing, { auto_note: 'Looks healthy (' + health.reason + ') — scheduling the rest' });
    releaseCanary_(id, AUTO_ACTOR);
    return 'released';
  }

  if (campaign.status === CAMPAIGN_STATUS.releasing) {
    releaseCanary_(id, AUTO_ACTOR); // a previous run stopped part-way; scheduling is idempotent
    return 'release resumed';
  }

  if (campaign.status === CAMPAIGN_STATUS.running) {
    const rows = prospectRowsFor_(id);
    const open = rows.filter(function (q) { return q.status === 'pending' || q.status === 'claimed'; });
    if (rows.length > 0 && open.length === 0) {
      transitionCampaign_(id, [CAMPAIGN_STATUS.running], CAMPAIGN_STATUS.completed, { auto_note: 'All sends finished' });
      try { notifyCampaignCompleted_(campaign); } catch (e) { /* telling people is best effort; the campaign is done either way */ }
      return 'completed';
    }
    noteAuto_(campaign, (rows.length - open.length) + ' of ' + rows.length + ' sent');
    return 'sending';
  }
  return '';
}

// ───────────────────────────── status for the screen ─────────────────────────────

/** Every automatic campaign with where it is, what it is waiting for, and per-sender approval. Newest first. */
function listAutoCampaigns() {
  const actor = requireMember_();
  const role = callerRole_();
  const campaigns = readRows_('Campaigns', function (c) { return !!c.auto_mode && ownsCampaign_(actor, role, c); })
    .sort(function (a, b) { return new Date(b.auto_started_at) - new Date(a.auto_started_at); }).slice(0, 25);
  if (campaigns.length === 0) return [];
  const ids = {};
  campaigns.forEach(function (c) { ids[c.id] = true; });
  const recipients = readRows_('Recipients', function (r) { return ids[r.campaign_id]; });
  const queue = readRows_('Queue', function (q) { return ids[q.campaign_id] && isProspectQueueRow_(q); });
  return campaigns.map(function (c) {
    const people = recipients.filter(function (r) { return r.campaign_id === c.id; }).length;
    const rows = queue.filter(function (q) { return q.campaign_id === c.id; });
    const sent = rows.filter(function (q) { return q.status === 'sent'; }).length;
    const noChecks = skipsChecks_(c);
    const step = (noChecks ? { awaiting_approval: 0, releasing: 1, running: 1, completed: 2 }
      : { awaiting_approval: 0, seeding: 1, preflight_passed: 2, canary_wait: 2, releasing: 3, running: 3, completed: 4 })[c.status];
    const approval = (c.status === CAMPAIGN_STATUS.awaiting_approval) ? approvalStateFromData_(c, approvalInputsFor_(c)).perSender : [];
    return { id: c.id, name: c.name, status: c.status, note: c.auto_note || '', startedBy: c.auto_started_by, startedAt: c.auto_started_at,
      people: people, sent: sent, scheduled: rows.length, step: step === undefined ? -1 : step, steps: noChecks ? AUTO_STEPS_NO_CHECKS : AUTO_STEPS, skipChecks: noChecks,
      attachment: attachmentMeta_(c),
      approvals: approval, projectedCompletion: c.projected_completion || '', stopped: c.status === CAMPAIGN_STATUS.paused || c.status === CAMPAIGN_STATUS.halted };
  });
}

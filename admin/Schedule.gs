/**
 * Turns queued Recipients into scheduled Queue rows using shared/Schedule.gs
 * math. Split from that file because everything here touches the Store —
 * Senders lookups, Queue writes, Recipients status updates — which is exactly
 * what shared/Schedule.gs's pure functions are kept free of for testability.
 */

/**
 * Per-day cap for one sender, as scheduleSlotForIndex_ wants it: the ramp (10 -> 15 ->
 * 20 a day), tightened by a fixed interval where the window cannot physically hold
 * more. Shared by real scheduling and the "how long will this take" estimate, so the
 * two cannot drift apart.
 */
function makeCapLookup_(senderRow, interval, windowMinutes) {
  return function (dayOffset) {
    const day = businessDayOffset_(new Date(), dayOffset);
    const cap = capForSenderToday_(senderRow.ramp_start_date, day, DAILY_CAP_RAMP, senderRow.daily_cap_override || null);
    // A fixed interval can be the tighter constraint: at 60-minute spacing an
    // 8-hour window physically holds 9 sends, however high the cap is.
    return interval ? Math.min(cap, slotsPerWindow_(interval, windowMinutes)) : cap;
  };
}
/**
 * Schedules one sender's slice of recipients, continuing from whatever index
 * that sender already has queued for this campaign (so canary -> release
 * doesn't restart day/slot numbering from zero).
 */
function planForSender_(campaign, senderEmail, recipients, queuedForCampaign) {
  // senderState_ also covers an expired delegation window. Scheduling against a
  // lapsed one queued jobs the agent would then refuse on every poll.
  const senderRow = findRow_('Senders', senderEmail);
  const state = senderState_(senderRow);
  if (!state.canSend) {
    throw new Error('Sender ' + senderEmail + ' cannot send — ' + state.reason
      + (state.exists ? '' : ' — see docs/BUILD_ORDER.md Stage 4'));
  }
  const alreadyQueued = queuedForCampaign.filter(function (q) { return q.sender_email === senderEmail; }).length;
  const win = campaignSendWindow_(campaign); // this campaign's own sending hours
  const windowMinutes = (win.endHour - win.startHour) * 60;
  const interval = campaign.interval_minutes ? Number(campaign.interval_minutes) : null;
  const capLookup = makeCapLookup_(senderRow, interval, windowMinutes);
  /**
   * Interval mode anchors on "now" for today only, so a campaign launched
   * mid-window starts immediately rather than at slots already in the past.
   * Later days start at the top of the window as usual.
   */
  const anchorFor_ = function (dayOffset, timeZone) {
    if (!interval || dayOffset > 0) return 0;
    const nowLocal = localMinutes_(new Date(), timeZone, formatInZoneViaUtilities_);
    return Math.max(0, nowLocal - win.startHour * 60);
  };
  /**
   * Is today's window (nearly) over in this time zone? Then the plan starts on the next business day, and EVERY day
   * moves with it. dueAtNotInPast_ used to move only today's slots to tomorrow, on top of the slots already planned
   * for tomorrow: a campaign started after about 16:40 put two days of email (40) on one day.
   */
  const startShift = {};
  const startShiftFor_ = function (timeZone) {
    if (interval) return 0;
    if (!(timeZone in startShift)) {
      const today = businessDayOffset_(new Date(), 0);
      const dayEnd = dueAtUtcForSlot_(today, win.startHour, windowMinutes, timeZone, formatInZoneViaUtilities_).getTime();
      startShift[timeZone] = Date.now() + 3 * 60000 >= dayEnd - 15 * 60000 ? 1 : 0; // the same test as dueAtNotInPast_
    }
    return startShift[timeZone];
  };
  const queueRows = [];
  let lastDue = null;
  recipients.forEach(function (recipient, idx) {
    const globalIndex = alreadyQueued + idx;
    const slot = scheduleSlotForIndex_(globalIndex, capLookup);
    const timeZone = campaign.tz_mode === 'recipient' ? recipient.recipient_tz : senderRow.timezone;
    if (!timeZone) {
      throw new Error('No timezone available for recipient ' + recipient.email + ' (tz_mode=' + campaign.tz_mode + ')');
    }
    const sendDate = businessDayOffset_(new Date(), slot.dayOffset + startShiftFor_(timeZone));
    const minuteOffset = interval
      ? fixedIntervalMinutes_(slot.slotIndex, interval, anchorFor_(slot.dayOffset, timeZone))
      : jitteredSlotMinutes_(slot.slotIndex, windowMinutes, slot.capThatDay, 0.4);
    // A fixed interval already anchors on "now" above; the spread-out default must not schedule into the past either.
    const dueAt = interval
      ? dueAtUtcForSlot_(sendDate, win.startHour, minuteOffset, timeZone, formatInZoneViaUtilities_)
      : dueAtNotInPast_(sendDate, minuteOffset, windowMinutes, timeZone, new Date(), win.startHour);
    queueRows.push({
      id: recipient.id + '-q',
      campaign_id: campaign.id,
      recipient_id: recipient.id,
      sender_email: senderEmail,
      due_at_utc: dueAt,
      status: 'pending',
      attempts: 0,
      idempotency_key: recipient.id + '-' + campaign.id,
      sent_message_id: '',
      sent_at: '',
      error: '',
    });
    lastDue = dueAt;
  });
  return { queueRows: queueRows, lastDue: lastDue };
}
/**
 * Schedules recipients across their assigned senders: plan everything in
 * memory, THEN write once.
 *
 * It used to append a Queue row and update the recipient one person at a time —
 * about 1-2 s each, so a 1,500-person list could not finish inside Apps Script's
 * six-minute limit, and a crash between the two writes left a pending Queue row
 * for a recipient still marked queued (a retry then wrote a duplicate Queue id).
 * Planning first also means a sender who cannot send fails the whole launch
 * before anything is written, instead of leaving earlier senders half-scheduled.
 * The Queue write skips ids already present, so re-running is harmless.
 */
function scheduleRecipients_(campaign, recipients) {
  const bySender = {};
  recipients.forEach(function (r) {
    (bySender[r.assigned_sender] = bySender[r.assigned_sender] || []).push(r);
  });
  const queuedForCampaign = readRows_('Queue', function (q) { return q.campaign_id === campaign.id; });
  const queueRows = [];
  const recipientPatches = {};
  let latest = null;
  Object.keys(bySender).forEach(function (senderEmail) {
    const plan = planForSender_(campaign, senderEmail, bySender[senderEmail], queuedForCampaign);
    plan.queueRows.forEach(function (q) {
      queueRows.push(q);
      recipientPatches[q.recipient_id] = { status: 'scheduled' };
    });
    if (plan.lastDue && (!latest || plan.lastDue > latest)) latest = plan.lastDue;
  });
  withLock_(function () {
    appendRows_('Queue', queueRows, { skipExistingBy: 'id' });
    updateRows_('Recipients', recipientPatches);
  });
  return latest;
}
function assertLaunchGatesClear_(campaign) {
  // Only a campaign that has been through preflight and a seed pass may launch.
  // Without this a halted or already-running campaign could be re-launched.
  if (campaign.status !== CAMPAIGN_STATUS.preflight_passed) {
    throw new Error('Campaign is ' + campaign.status + ' — it must be preflight_passed (preflight + seed pass) to launch');
  }
  const preflight = runPreflight_(campaign);
  if (!preflight.ok) {
    throw new Error('Preflight failing: ' + preflight.checks.filter(function (c) { return !c.ok && c.blocking !== false; }).map(function (c) { return c.name; }).join(', '));
  }
  if (!campaign.seed_passed_at) throw new Error('Seed send has not been confirmed passed');
  const seedAgeHours = (new Date() - new Date(campaign.seed_passed_at)) / (60 * 60 * 1000);
  if (seedAgeHours > GOVERNANCE.seedSendMaxAgeHours) {
    throw new Error('Seed pass is ' + Math.round(seedAgeHours) + 'h old, exceeds the ' + GOVERNANCE.seedSendMaxAgeHours + 'h freshness window — re-seed');
  }
  // Not a bare exec_approved_at check: a sender on blanket approval already
  // gave their permission when they granted the delegation, and is
  // deliberately never shown a per-campaign review queue. Requiring an
  // explicit approval from them is a gate with nobody on the other side.
  // See execApprovalStatus_ in admin/Delegation.gs.
  const approval = execApprovalStatus_(campaign);
  if (!approval.ok) throw new Error('Not approved to send yet — ' + approval.reason);
}

/** Schedules only the first 5 recipients (by import order) and holds everything else back. */
function launchCampaignCanary(campaignId) {
  const admin = requireAdmin_();
  launchCanary_(campaignId, admin, CAMPAIGN_STATUS.canary);
}
/**
 * The first few sends, chosen so EVERY sender in the campaign is represented — the
 * first five people in import order could all belong to one sender, and a second
 * sender's setup problem would then go unnoticed until the full release.
 */
function pickCanary_(queued, size) {
  const picked = [];
  const taken = {};
  const bySender = {};
  queued.forEach(function (r) {
    if (!bySender[r.assigned_sender]) { bySender[r.assigned_sender] = true; picked.push(r); taken[r.id] = true; }
  });
  queued.forEach(function (r) { if (picked.length < size && !taken[r.id]) { picked.push(r); taken[r.id] = true; } });
  return picked.slice(0, Math.max(size, Object.keys(bySender).length));
}
/**
 * Does the work of launchCampaignCanary without a signed-in user, so the automatic
 * flow's background trigger can call it. The public wrapper above is the only gate;
 * `actor` is a name for the audit log ('system:auto-advance' for the trigger).
 */
function launchCanary_(campaignId, actor, toStatus) {
  const campaign = getCampaign_noAuth_(campaignId);
  assertLaunchGatesClear_(campaign);
  const queued = readRows_('Recipients', function (r) { return r.campaign_id === campaignId && r.status === 'queued'; });
  if (queued.length === 0) throw new Error('No queued recipients to launch');
  const canary = pickCanary_(queued, 5);
  scheduleRecipients_(campaign, canary);
  transitionCampaign_(campaignId, [CAMPAIGN_STATUS.preflight_passed], toStatus, { canary_launched_at: new Date() });
  logEvent_(actor, 'admin_action', { campaignId: campaignId, detail: { action: 'launch_canary', count: canary.length } });
}
/** Schedules everyone still queued, after an admin has reviewed the canary's real sends. */
function releaseCanary(campaignId) {
  const admin = requireMember_();
  // Releasing is the human judgement that the first emails looked right. A requester who only asked for the
  // campaign is not placed to make it; the person who set it up (or an admin) is.
  if (callerRole_() !== 'admin' && String(getCampaign_noAuth_(campaignId).created_by || '').toLowerCase() !== admin) {
    throw new Error('Only the person who set this campaign up (or an admin) can release it.');
  }
  releaseCanary_(campaignId, admin);
}
function releaseCanary_(campaignId, actor) {
  const campaign = getCampaign_noAuth_(campaignId);
  // 'releasing' is the automatic flow's own claim — allowed so a run that stopped part-way can be repeated.
  const from = [CAMPAIGN_STATUS.canary, CAMPAIGN_STATUS.canary_wait, CAMPAIGN_STATUS.releasing];
  if (from.indexOf(campaign.status) === -1) throw new Error('Campaign is not waiting for release (is: ' + campaign.status + ')');
  const remaining = readRows_('Recipients', function (r) { return r.campaign_id === campaignId && r.status === 'queued'; });
  const lastDue = scheduleRecipients_(campaign, remaining);
  transitionCampaign_(campaignId, from, CAMPAIGN_STATUS.running, {
    canary_released_at: new Date(),
    projected_completion: lastDue ? lastDue.toISOString().slice(0, 10) : campaign.projected_completion,
  });
  logEvent_(actor, 'admin_action', { campaignId: campaignId, detail: { action: 'release_canary', count: remaining.length } });
}
/**
 * Exec self-approval — a named sender in the campaign's pool confirming they
 * stand behind this content going out under their name (README: "per-campaign
 * exec approval gate before first send"). Deliberately a separate guard from
 * requireAdmin_(), since the approving exec is very often not on the admin
 * allowlist. No dedicated exec-facing page yet — see docs/BUILD_ORDER.md Stage 6/7.
 */
function approveCampaignAsExec(campaignId) {
  const email = Session.getActiveUser().getEmail();
  const campaign = getCampaign_noAuth_(campaignId);
  const pool = (campaign.sender_pool || '').split(',').filter(Boolean);
  if (pool.indexOf(email) === -1) {
    throw new Error('Not authorized: ' + email + ' is not in this campaign\'s sender pool');
  }
  // This sender's own answer, recorded against this sender. It no longer stamps the
  // campaign as a whole: with several senders, one person approving must not clear
  // the gate for the rest (shared/Approval.gs).
  recordCampaignApproval_(campaignId, email, 'approved', email);
  logEvent_(email, 'admin_action', { campaignId: campaignId, detail: { action: 'exec_approve' } });
}

/** getCampaign() is admin-gated; exec approval needs the same read without requireAdmin_(). */
function getCampaign_noAuth_(campaignId) {
  const c = findRow_('Campaigns', campaignId);
  if (!c) throw new Error('No such campaign: ' + campaignId);
  return c;
}

/**
 * Complaint rate has no API — Google Postmaster Tools is the only source,
 * and it's a manual daily glance, not a webhook. An admin reads the number
 * off Postmaster and enters it here; the same GOVERNANCE.complaintRateHaltPct
 * threshold that governs bounce rate governs this too.
 */
function recordComplaintRate(senderEmail, dateStr, complaintRatePct) {
  const admin = requireAdmin_();
  const existing = readRows_('Health', function (h) { return h.date === dateStr && h.sender_email === senderEmail; })[0];
  upsertHealth_({
    date: dateStr, sender_email: senderEmail,
    sent: existing ? existing.sent : 0,
    bounced: existing ? existing.bounced : 0,
    replied: existing ? existing.replied : 0,
    unsubscribed: existing ? existing.unsubscribed : 0,
    bounce_rate: existing ? existing.bounce_rate : 0,
    complaint_rate: complaintRatePct,
  });
  logEvent_(admin, 'admin_action', { senderEmail: senderEmail, detail: { action: 'record_complaint_rate', dateStr: dateStr, complaintRatePct: complaintRatePct } });
  if (complaintRatePct > GOVERNANCE.complaintRateHaltPct) {
    setKillSwitch_(true, admin + ' (complaint_rate_breach:' + senderEmail + ')');
    logEvent_('system', 'halt', { senderEmail: senderEmail, detail: { reason: 'complaint_rate', rate: complaintRatePct } });
  }
}

/** Admin-facing kill switch controls — the one-click stop the exec dashboard and the admin console both need. */
function setKillSwitch(on) {
  const admin = requireAdmin_();
  setKillSwitch_(on, admin);
}

function getKillSwitchStatus() {
  requireAdmin_();
  return isKillSwitchOn_();
}

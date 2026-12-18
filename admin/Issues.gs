/**
 * Issues — what needs a person, with a lifecycle.
 *
 * The old monitor appended a row to Incidents each time a detector fired and never
 * closed it, so the Health page showed alerts about a sender removed months ago next to
 * a headline that said all was well. Here the detectors do not append; they DESCRIBE
 * the conditions that exist right now, and `reconcileIssues_` makes the Issues tab match:
 *
 *   a condition that is new        -> an issue is opened, and the right people are emailed once
 *   a condition that persists      -> the same issue is refreshed (size, wording), not repeated
 *   a condition that has cleared   -> the issue is resolved BY THE SYSTEM, and (where it
 *                                     mattered) the people who were told hear that it is over
 *
 * A sender that no longer exists, was revoked, or whose window ended is never "a dead agent":
 * detectors only look at senders that are supposed to be sending, and only raise an issue when
 * there is work that is stuck. Idle is not broken.
 *
 * Runs from the 5-minute background trigger (advanceCampaigns_), which has no signed-in user,
 * so nothing here calls requireAdmin_; the public wrappers at the bottom do.
 */
const ISSUE_ACTIVE_CAMPAIGN_STATUSES = ['awaiting_approval', 'seeding', 'canary', 'canary_wait', 'releasing', 'running'];
const ISSUE_WAITING_APPROVAL_HOURS = 4;
const ISSUE_OPTOUT_CHECK_HOURS = 24;
const ISSUE_MIN_MAIL_QUOTA = 20;
/** Kinds only the 15-minute health check (runHealthCheck_) raises and resolves. */
const HEALTH_CHECK_ISSUE_KINDS = ['selftest', 'pixel_down', 'pixel_blocklisted'];

/** Fixes each kind offers on the Home screen; the screen maps ids to buttons. */
function issueFixes_(kind) {
  const map = {
    agent_dead: [{ id: 'restart_link', label: 'Send restart link' }, { id: 'assign', label: 'Assign' }],
    queue_backlog: [{ id: 'restart_link', label: 'Send restart link' }, { id: 'assign', label: 'Assign' }],
    needs_release: [{ id: 'release', label: 'Release the rest' }, { id: 'stop', label: 'Stop campaign' }],
    waiting_approval: [{ id: 'nudge', label: 'Remind them' }, { id: 'assign', label: 'Assign' }],
    campaign_stopped: [{ id: 'assign', label: 'Assign' }],
    kill_switch_on: [{ id: 'goto_kill', label: 'Open the kill switch' }],
    sender_paused: [{ id: 'resume_sender', label: 'Resume sending' }, { id: 'assign', label: 'Assign' }],
    window_lapsed: [{ id: 'assign', label: 'Assign' }],
    unverified_risk: [{ id: 'goto_lists', label: 'Open lists' }, { id: 'assign', label: 'Assign' }],
    optout_check_overdue: [{ id: 'optouts_checked', label: 'I checked — nothing new' }, { id: 'optouts_paste', label: 'Paste opt-outs' }],
  };
  return map[kind] || [{ id: 'assign', label: 'Assign' }];
}

function hoursBetween_(from, to) {
  return Math.max(0, (new Date(to) - new Date(from)) / 3600000);
}

function senderLabel_(row) {
  return (row && row.display_name) || (row && row.email) || 'a sender';
}

/** Who asked for a campaign: the address on the request it came from, else whoever created it. */
function requesterOf_(campaign) {
  const ref = String(campaign.request_ref || '');
  const fromRef = ref.indexOf('|') !== -1 ? ref.split('|')[1] : '';
  return String(fromRef || campaign.created_by || '').toLowerCase();
}

/** Whoever pressed Send / set the campaign up. */
function runnerOf_(campaign) {
  return String(campaign.auto_started_by || campaign.created_by || '').toLowerCase();
}

// ───────────────────────────── detectors ─────────────────────────────

/**
 * The conditions that exist right now, as an array of
 * { kind, key, severity, people, summary, detail, campaignId, senderEmail }.
 * `key` is the identity of a condition: the same key on the next run is the same issue.
 */
function desiredIssues_(now) {
  const out = [];
  const senders = readRows_('Senders');
  const campaigns = readRows_('Campaigns', function (c) { return c.status !== TEST_CAMPAIGN_STATUS; });
  const pending = readRows_('Queue', function (q) { return q.status === 'pending' && isProspectQueueRow_(q); });
  const active = campaigns.filter(function (c) { return ISSUE_ACTIVE_CAMPAIGN_STATUSES.indexOf(c.status) !== -1; });
  const recipientsOf = {};
  readRows_('Recipients').forEach(function (r) { recipientsOf[r.campaign_id] = (recipientsOf[r.campaign_id] || 0) + 1; });

  // Agents that stopped while there was work for them.
  senders.forEach(function (s) {
    const st = senderState_(s, now);
    if (!st.canSend || !st.stale) return;               // not supposed to be sending, or alive
    const mine = pending.filter(function (q) { return q.sender_email === s.email; });
    const due = mine.filter(function (q) { return new Date(q.due_at_utc) <= now; });
    const inActive = active.some(function (c) { return String(c.sender_pool || '').split(',').indexOf(s.email) !== -1; });
    if (!mine.length && !inActive) return;              // idle is not broken
    const since = s.last_heartbeat ? istLabel_(s.last_heartbeat) : 'ever';
    out.push({
      kind: 'agent_dead', key: 'agent_dead:' + s.email, severity: 'critical', senderEmail: s.email,
      people: mine.length || 1,
      summary: 'Sending is stuck on ' + senderLabel_(s) + (due.length ? ' — ' + due.length + ' email(s) waiting' : ' — ' + mine.length + ' email(s) scheduled'),
      detail: senderLabel_(s) + '\'s sending app has not checked in since ' + since + '. They need to open their restart link once.',
    });
  });

  // An agent that looks alive but is not pulling work.
  senders.forEach(function (s) {
    const st = senderState_(s, now);
    if (!st.canSend || st.stale) return;                // dead ones are handled above
    const overdue = pending.filter(function (q) {
      return q.sender_email === s.email && (now - new Date(q.due_at_utc)) > MONITOR_WINDOW_MIN * 60000;
    });
    if (overdue.length < 3) return;
    out.push({
      kind: 'queue_backlog', key: 'queue_backlog:' + s.email, severity: 'warn', senderEmail: s.email, people: overdue.length,
      summary: senderLabel_(s) + ' has ' + overdue.length + ' emails more than an hour late',
      detail: 'Their app is checking in but not sending. Opening the restart link makes it check in and send straight away, and this clears itself once the emails are out.',
    });
  });

  active.forEach(function (c) {
    const people = recipientsOf[c.id] || 0;
    const startedHours = c.auto_started_at ? hoursBetween_(c.auto_started_at, now) : 0;
    if (c.status === 'awaiting_approval' && startedHours >= ISSUE_WAITING_APPROVAL_HOURS) {
      out.push({ kind: 'waiting_approval', key: 'waiting_approval:' + c.id, severity: 'warn', campaignId: c.id, people: people,
        summary: '"' + c.name + '" has waited ' + Math.round(startedHours) + ' hours for approval',
        detail: c.auto_note || 'Waiting for the senders to say yes.' });
    }
    if (c.status === 'canary_wait' && /^Needs a person/.test(c.auto_note || '')) {
      out.push({ kind: 'needs_release', key: 'needs_release:' + c.id, severity: 'warn', campaignId: c.id, people: people,
        summary: '"' + c.name + '": first emails sent — waiting for you to release the rest',
        detail: String(c.auto_note).replace(/^Needs a person:\s*/, '') });
    }
  });

  pausedSenderIssues_(senders, pending).forEach(function (i) { out.push(i); });
  lapsedWindowIssues_(senders, pending, now).forEach(function (i) { out.push(i); });

  // Stopped because something failed (not because a person pressed Stop).
  campaigns.forEach(function (c) {
    const failedStop = (c.status === 'paused' && c.auto_mode && !/^Stopped by /.test(c.auto_note || ''));
    const rejected = c.status === 'halted' && c.auto_mode;
    if (!failedStop && !rejected) return;
    out.push({ kind: 'campaign_stopped', key: 'campaign_stopped:' + c.id, severity: 'critical', campaignId: c.id,
      people: recipientsOf[c.id] || 0,
      summary: '"' + c.name + '" is stopped',
      detail: c.auto_note || (rejected ? 'A sender rejected it.' : 'It stopped after a failure.') });
  });

  if (isKillSwitchOn_()) {
    const row = findRow_('Control', 'kill_switch');
    out.push({ kind: 'kill_switch_on', key: 'kill_switch_on', severity: 'critical', people: Math.max(1, pending.length),
      summary: 'All sending is stopped for everyone',
      detail: 'Turned on by ' + (row ? row.updated_by : 'unknown') + (row && row.updated_at ? ' at ' + istLabel_(row.updated_at) : '')
        + (row && /^system:bounce/.test(String(row.updated_by)) ? ' — it switched itself on because bounces went over the limit.' : '.') });
  }

  // Opt-outs: with no reply detection a person has to look. Raised only for senders who are sending.
  const nowMs = now.getTime();
  senders.forEach(function (s) {
    if (!senderState_(s, now).canSend) return;
    const signals = s.capabilities && s.capabilities.signals === true;
    if (signals) return;
    const sentWeek = readRows_('Queue', function (q) {
      return q.sender_email === s.email && q.status === 'sent' && isProspectQueueRow_(q) && q.sent_at && (nowMs - new Date(q.sent_at)) < 7 * 864e5;
    });
    if (!sentWeek.length) return;
    // Size = who could plausibly have replied STOP and not been seen: those emailed in the last 3 days.
    const sentRecently = Math.max(1, sentWeek.filter(function (q) { return (nowMs - new Date(q.sent_at)) < 3 * 864e5; }).length);
    const checked = findRow_('Control', 'optout_checked:' + s.email);
    const hours = checked ? hoursBetween_(checked.value, now) : null;
    if (hours !== null && hours < ISSUE_OPTOUT_CHECK_HOURS) return;
    out.push({ kind: 'optout_check_overdue', key: 'optout_check_overdue:' + s.email, severity: 'warn', senderEmail: s.email, people: sentRecently,
      summary: 'Opt-out check overdue for ' + senderLabel_(s),
      detail: (hours === null ? 'Never checked.' : 'Last checked ' + Math.round(hours) + ' hours ago.')
        + ' We cannot see replies automatically, so someone must look for "stop" replies in ' + senderLabel_(s) + '\'s inbox.' });
  });

  try {
    const v = detectVerificationRisk_();
    if (v) out.push({ kind: 'unverified_risk', key: 'unverified_risk', severity: 'warn', people: 5, summary: v.summary, detail: v.detail });
  } catch (e) { /* ignore */ }

  return out;
}

/** A sender the bounce rule paused. One issue per sender, and it is the only alert about those bounces. */
function pausedSenderIssues_(senders, pending) {
  return senders.filter(function (s) { return s.status === 'paused'; }).map(function (s) {
    const waiting = pending.filter(function (q) { return q.sender_email === s.email; }).length;
    return { kind: 'sender_paused', key: 'sender_paused:' + s.email, severity: 'critical', senderEmail: s.email, people: Math.max(1, waiting),
      summary: senderLabel_(s) + ' is paused' + (waiting ? ' — ' + waiting + ' email(s) waiting' : ''),
      detail: (senderPauseReason_(s.email) || 'Sending was stopped') + '. Nobody else is affected. Look at the addresses that bounced, then resume.' };
  });
}

/**
 * A sender whose approved days ended while mail was still waiting for them. A lapse from long ago with old mail still on the books
 * is history, not a problem for today (the "August problem"), so only the last 30 days count.
 */
function lapsedWindowIssues_(senders, pending, now) {
  const out = [];
  senders.forEach(function (s) {
    if (s.status === 'revoked' || s.status === 'paused' || !senderState_(s, now).expired) return;
    if (!((now - new Date(s.sends_expire_at)) < 30 * 864e5)) return;
    const waiting = pending.filter(function (q) { return q.sender_email === s.email; }).length;
    if (!waiting) return;
    out.push({ kind: 'window_lapsed', key: 'window_lapsed:' + s.email, severity: 'critical', senderEmail: s.email, people: waiting,
      summary: senderLabel_(s) + '\'s approval has ended — ' + waiting + ' email(s) cannot go out',
      detail: 'The days ' + senderLabel_(s) + ' approved ended ' + istLabel_(s.sends_expire_at) + '. The rest of their list stays unsent until they approve more days.' });
  });
  return out;
}

// ───────────────────────────── reconcile ─────────────────────────────

function newIssueId_() {
  return 'i' + Utilities.getUuid().split('-')[0];
}

/**
 * Makes the Issues tab match `desired`. One read, one append, one update, under one lock.
 * Returns the rows that were opened and the rows that were resolved, for notification.
 */
function reconcileIssues_(desired, now, opts) {
  ensureTab_('Issues');
  // Two producers share the tab: the 5-minute check (everything except self-test) and the
  // 15-minute self-test. Each may only resolve ITS OWN kinds, or they would keep closing each other's.
  const managed = (opts && opts.kinds) || null;
  const mine = function (kind) { return managed ? managed.indexOf(kind) !== -1 : HEALTH_CHECK_ISSUE_KINDS.indexOf(kind) === -1; };
  const open = readRows_('Issues', function (i) { return i.state === 'open' && mine(i.kind); });
  const byKey = {};
  open.forEach(function (i) { byKey[i.subject_key] = i; });
  const campaigns = {};
  readRows_('Campaigns').forEach(function (c) { campaigns[c.id] = c; });

  const seen = {};
  const toAppend = [];
  const patches = {};
  const opened = [];
  const resolved = [];

  desired.forEach(function (d) {
    seen[d.key] = true;
    const existing = byKey[d.key];
    if (existing) {
      patches[existing.id] = { last_seen_at: now, people: d.people, severity: d.severity, summary: d.summary, detail: d.detail };
      return;
    }
    const campaign = d.campaignId ? campaigns[d.campaignId] : null;
    const row = {
      id: newIssueId_(), kind: d.kind, subject_key: d.key, campaign_id: d.campaignId || '', sender_email: d.senderEmail || '',
      people: d.people, severity: d.severity, state: 'open', summary: d.summary, detail: d.detail,
      opened_at: now, last_seen_at: now, resolved_at: '', resolved_by: '', assigned_to: '', due_date: '',
      requester_email: campaign ? requesterOf_(campaign) : '', notified: '', note: '',
    };
    toAppend.push(row);
    opened.push(row);
  });
  open.forEach(function (i) {
    if (seen[i.subject_key]) return;
    patches[i.id] = { state: 'resolved', resolved_at: now, resolved_by: 'system' };
    resolved.push(i);
  });
  withLock_(function () {
    appendRows_('Issues', toAppend);
    updateRows_('Issues', patches);
  });
  return { opened: opened, resolved: resolved };
}

// ───────────────────────────── telling people ─────────────────────────────

function adminEmails_() {
  return ADMIN_ALLOWLIST.map(function (e) { return String(e).toLowerCase(); });
}

function consoleUrl_() {
  try { return domainScopedUrl_(ScriptApp.getService().getUrl()); } catch (e) { return ''; }
}

/** Whom an issue is for. Never the same person twice. */
function issueAudience_(issue, campaign) {
  const to = {};
  const add = function (e) { if (e) to[String(e).toLowerCase()] = true; };
  const kind = issue.kind;
  if (kind === 'agent_dead' || kind === 'queue_backlog' || kind === 'optout_check_overdue') add(issue.sender_email);
  if (campaign) { add(runnerOf_(campaign)); if (kind !== 'agent_dead') add(requesterOf_(campaign)); }
  adminEmails_().forEach(add);
  return Object.keys(to).filter(function (e) { return /@/.test(e); });
}

function sendIssueMail_(to, subject, body) {
  if (MailApp.getRemainingDailyQuota() < ISSUE_MIN_MAIL_QUOTA) return false;
  try { MailApp.sendEmail({ to: to, name: 'MIS Outreach', subject: subject, body: body }); return true; }
  catch (e) { return false; }
}

/** Emails each person once per issue; the sender of a stuck agent also gets the one-click restart link. */
function notifyIssueOpened_(issue) {
  const campaign = issue.campaign_id ? findRow_('Campaigns', issue.campaign_id) : null;
  const who = issueAudience_(issue, campaign);
  const told = [];
  who.forEach(function (email) {
    const lines = [issue.summary, '', issue.detail];
    const stuckAgent = issue.kind === 'agent_dead' || issue.kind === 'queue_backlog';
    if (stuckAgent && email === String(issue.sender_email).toLowerCase()) {
      lines.push('', 'To get it going again, open this once while signed in as yourself:', agentRepairUrlFor_(email));
    } else if (stuckAgent && issue.sender_email) {
      // The detail text talks about "the restart link"; the person reading this is not the sender, so give them the link to pass on.
      lines.push('', 'To get it going again, ' + issue.sender_email + ' opens this once while signed in as themselves:', agentRepairUrlFor_(issue.sender_email));
      if (consoleUrl_()) lines.push('', 'Console: ' + consoleUrl_());
    } else if (consoleUrl_()) {
      lines.push('', 'Open it: ' + consoleUrl_());
    }
    if (sendIssueMail_(email, (issue.severity === 'critical' ? 'Needs you now: ' : 'Needs attention: ') + issue.summary, lines.join('\n'))) told.push(email);
  });
  try { notifyChat_({ severity: issue.severity, summary: issue.summary, detail: issue.detail, detector: issue.kind }); } catch (e) { /* chat is optional */ }
  if (told.length) updateRow_('Issues', issue.id, { notified: told.join(',') });
  return told;
}

/** When a problem clears, the people who were told hear that it is over — they should not have to come and look. */
function notifyIssueResolved_(issue) {
  const told = String(issue.notified || '').split(',').filter(Boolean);
  const people = told.filter(function (e) { return e !== String(issue.sender_email).toLowerCase(); });
  people.forEach(function (email) {
    sendIssueMail_(email, 'Resolved: ' + issue.summary, 'This has cleared by itself, so nothing is needed from you.\n\n' + issue.summary);
  });
}

/** The people who asked for a campaign hear when it is done. */
function notifyCampaignCompleted_(campaign) {
  const sent = readRows_('Queue', function (q) { return q.campaign_id === campaign.id && isProspectQueueRow_(q) && q.status === 'sent'; }).length;
  const to = {};
  [requesterOf_(campaign), runnerOf_(campaign)].forEach(function (e) { if (/@/.test(e)) to[e] = true; });
  Object.keys(to).forEach(function (email) {
    sendIssueMail_(email, 'Finished: ' + campaign.name,
      '"' + campaign.name + '" has finished sending — ' + sent + ' email(s) went out.\n\n'
      + 'Replies and bounces: we cannot yet see these automatically, so check the sender\'s inbox for replies.'
      + (consoleUrl_() ? '\n\nOpen it: ' + consoleUrl_() : ''));
  });
}

// ───────────────────────────── the check ─────────────────────────────

/** Detect, reconcile, tell. Called by the 5-minute trigger and by "Check now". */
function runIssueCheck_(now, desiredOverride, opts) {
  const at = now || new Date();
  const result = reconcileIssues_(desiredOverride || desiredIssues_(at), at, opts);
  result.opened.forEach(function (i) { try { notifyIssueOpened_(i); } catch (e) { console.log('notify failed: ' + e.message); } });
  result.resolved.forEach(function (i) { try { notifyIssueResolved_(i); } catch (e) { /* best effort */ } });
  return { opened: result.opened.length, resolved: result.resolved.length };
}

// ───────────────────────────── what an operator can do ─────────────────────────────

/** "Check now" — same code the trigger runs. */
function checkIssuesNow() {
  requireAdmin_();
  return runIssueCheck_(new Date());
}

/** Hand an issue to a named person, with a date. It stays on Home until the condition clears. */
function assignIssue(issueId, assigneeEmail, dueDate, note) {
  const actor = requireAdmin_();
  const issue = findRow_('Issues', issueId);
  if (!issue) throw new Error('No such issue');
  const to = String(assigneeEmail || '').toLowerCase().trim();
  if (!isAllowedAgentUser_(to)) throw new Error('Assign to a @' + REPLY_TO_DOMAIN + ' address');
  const due = String(dueDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) throw new Error('Pick a date it should be fixed by');
  updateRow_('Issues', issueId, { assigned_to: to, due_date: due, note: String(note || '').slice(0, 300) });
  sendIssueMail_(to, 'Assigned to you: ' + issue.summary,
    actor + ' asked you to fix this by ' + due + '.\n\n' + issue.summary + '\n\n' + issue.detail
    + (note ? '\n\nNote: ' + note : '') + (consoleUrl_() ? '\n\nOpen it: ' + consoleUrl_() : ''));
  logEvent_(actor, 'admin_action', { detail: { action: 'assign_issue', issueId: issueId, to: to, due: due } });
  return { assignedTo: to, due: due };
}

/** Emails a sender their one-click restart link (the fix for a stuck agent). */
function emailSenderRestartLink(senderEmail) {
  const actor = requireAdmin_();
  const email = String(senderEmail || '').toLowerCase().trim();
  const row = findRow_('Senders', email);
  if (!row) throw new Error('No such sender: ' + email);
  const sent = sendIssueMail_(email, 'Please restart your sending app (one click)',
    actor + ' asked you to open this once, signed in as yourself, to get your sending going again:\n\n' + agentRepairUrlFor_(email)
    + '\n\nNothing is read from your inbox; this only restarts the part that sends.');
  if (!sent) throw new Error('The email could not be sent — try again in a minute');
  logEvent_(actor, 'admin_action', { senderEmail: email, detail: { action: 'email_restart_link' } });
  return { sentTo: email };
}

/** Puts a sender the bounce rule paused back to work. Counting bounces starts again from now. */
function resumePausedSender(senderEmail) {
  const actor = requireAdmin_();
  const email = String(senderEmail || '').toLowerCase().trim();
  if (!resumeSender_(email, actor)) throw new Error('That sender is not paused.');
  return { resumed: email };
}

/** Re-asks the senders a campaign is still waiting on. */
function nudgeApproval(campaignId) {
  const actor = requireMember_();
  const role = callerRole_();
  const campaign = getCampaign_noAuth_(campaignId);
  assertOwnsCampaign_(actor, role, campaign);
  if (campaign.status !== 'awaiting_approval') throw new Error('This campaign is not waiting for approval');
  const state = approvalStateFromData_(campaign, approvalInputsFor_(campaign));
  const asked = [];
  state.perSender.forEach(function (p) {
    if (p.state === 'approved') return;
    const pendingRequest = readRows_('Delegations', function (d) { return d.delegator_email === p.email && d.status === 'pending'; })[0];
    try {
      if (pendingRequest) {
        if (role !== 'admin') return; // re-sending an invitation to someone not yet set up is an admin's job
        emailDelegationInvite(pendingRequest.id, true); asked.push(p.email); return;
      }
      if (p.state === 'waiting') {
        const cache = CacheService.getScriptCache();
        const key = 'nudge:' + campaignId + ':' + p.email;
        if (cache.get(key)) return; // already reminded within the hour — a button must not become a way to pester someone
        cache.put(key, '1', 3600);
        MailApp.sendEmail({ to: p.email, replyTo: actor, name: 'MIS Outreach', subject: 'Reminder: a campaign is waiting for your approval',
          body: 'A campaign called "' + campaign.name + '" is waiting for your approval. Open your page to read it and approve or reject:\n' + agentDashboardUrl_(p.email) });
        asked.push(p.email);
      }
    } catch (e) { /* throttled or unmailable: reported by omission */ }
  });
  logEvent_(actor, 'admin_action', { campaignId: campaignId, detail: { action: 'nudge_approval', asked: asked } });
  return { asked: asked };
}

/**
 * Records that someone looked for opt-outs in a sender's inbox, optionally with the addresses they
 * found (which are suppressed at once). This is the fallback while replies cannot be read
 * automatically; it makes "did anyone check?" a recorded fact instead of an assumption.
 */
function markOptoutsChecked(senderEmail, pastedAddresses) {
  const actor = requireAdmin_();
  const email = String(senderEmail || '').toLowerCase().trim();
  if (!findRow_('Senders', email)) throw new Error('No such sender: ' + email);
  const suppressed = String(pastedAddresses || '').trim() ? manuallySuppressBulk(pastedAddresses, 'opt-out found by ' + actor) : { suppressed: 0, invalid: [] };
  upsertRow_('Control', { key: 'optout_checked:' + email, value: new Date().toISOString(), updated_at: new Date(), updated_by: actor });
  logEvent_(actor, 'admin_action', { senderEmail: email, detail: { action: 'optouts_checked', suppressed: suppressed.suppressed } });
  runIssueCheck_(new Date());
  return suppressed;
}

/** Records a meeting booked with someone on a campaign — the only source of the "meetings" number. */
function logMeeting(campaignId, email) {
  const actor = requireMember_();
  assertOwnsCampaign_(actor, callerRole_(), getCampaign_noAuth_(campaignId));
  const target = String(email || '').toLowerCase().trim();
  const row = readRows_('Recipients', function (r) { return r.campaign_id === campaignId && String(r.email).toLowerCase() === target; })[0];
  if (!row) throw new Error(target + ' is not on that campaign');
  updateRow_('Recipients', row.id, { meeting_at: new Date() });
  logEvent_(actor, 'admin_action', { campaignId: campaignId, recipientId: row.id, detail: { action: 'log_meeting' } });
  return { logged: true };
}

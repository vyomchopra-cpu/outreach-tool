/**
 * Everything a sender agent calls over HTTP, via doPost in this project's
 * own Code.gs — a project SEPARATE from admin/, deployed executeAs:"USER_DEPLOYING".
 *
 * Why separate: this used to live in admin/ (executeAs:"USER_ACCESSING"),
 * authenticated by Session.getActiveUser() (the caller's real Google
 * identity) PLUS a per-sender secret. That two-factor design was correct on
 * paper, but in practice, this Workspace's OAuth policy rejects
 * Bearer-token calls from one unverified internal Apps Script project to
 * another's USER_ACCESSING web app — Google's front door returns a bare
 * "WWW-Authenticate: Bearer" 401 before the script ever runs, even for a
 * same-domain, same-person token, discovered empirically during pilot
 * onboarding (see git history / docs/ARCHITECTURE.md §3 for the full
 * diagnosis). executeAs:"USER_DEPLOYING" sidesteps this because Google doesn't need to
 * resolve the caller's identity at all — the script always runs as its
 * owner regardless of who calls it.
 *
 * The honest trade-off: Session.getActiveUser() inside this project always
 * returns the deploying admin, never the real caller, so identity can no
 * longer be cross-checked against the claimed sender email. Authentication
 * for this narrow surface is now secret-only (requireSender_ below) — a
 * 144-bit random value (two UUIDs) generated at onboarding, hashed at rest,
 * never transmitted except over HTTPS to this one endpoint. This surface
 * can only poll for pre-approved work and report status/signals; it cannot
 * create or launch campaigns — that stays behind the admin console's own,
 * untouched, fully identity-gated deployment (admin/Code.gs, USER_ACCESSING).
 */

function sha256Hex_(text) {
  const raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text);
  return raw.map(function (b) { return ((b + 256) % 256).toString(16).padStart(2, '0'); }).join('');
}

function requireSender_(email, secret) {
  const row = findRow_('Senders', email);
  if (!row) throw new Error('Unknown sender: ' + email);
  if (row.secret_hash !== sha256Hex_(secret)) throw new Error('Bad secret for ' + email);
  return row;
}

/**
 * First call an agent ever makes. gateway/ is deployed access:ANYONE_ANONYMOUS
 * (see file header) — no Google auth layer, no identity cross-check possible.
 * Without a guard, anyone on the internet could pre-register any email
 * before the real exec does, since there's no existing secret_hash to check
 * yet. SENDER_POOL (shared/Config.gs, admin-controlled) is the guard: only
 * an email an admin has explicitly listed as an intended pilot sender can
 * ever be registered. This doesn't verify the caller — SENDER_POOL is a
 * config allowlist, not proof of who's calling — but it closes the "squat
 * an arbitrary address" hole down to "squat one of a small, admin-chosen set."
 */
function registerSender(email, secretPlain, displayName, timezone) {
  const allowed = SENDER_POOL.some(function (s) { return s.email === email; });
  if (!allowed) throw new Error(email + ' is not in SENDER_POOL — an admin must add it (shared/Config.gs) before this account can register');
  const existing = findRow_('Senders', email);
  // A blank secret_hash means an admin has deliberately cleared it
  // (admin/Delegation.gs resetSenderKey) precisely so this agent can re-key.
  // Without that, an agent whose local secret is lost or unreadable is stuck
  // forever: it cannot authenticate, and it cannot re-register either.
  if (existing && existing.secret_hash) {
    throw new Error('Sender already registered: ' + email + ' — ask an admin to reset the key first');
  }
  upsertRow_('Senders', {
    email: email,
    display_name: displayName,
    status: 'active',
    ramp_start_date: new Date(),
    daily_cap_override: '',
    timezone: timezone,
    agent_version: '',
    last_heartbeat: new Date(),
    secret_hash: sha256Hex_(secretPlain),
    consent_recorded_at: new Date(),
    // Blank = permanent. This path is SELF-onboarding: someone in SENDER_POOL
    // setting themselves up to send under their own name, where there is no
    // third party whose permission is at stake. Delegated sending — an
    // operator sending as someone else — never comes through here; it goes
    // through approveDelegation below, which is the only path that writes a
    // time-boxed sends_expire_at, and only ever from the delegator's own
    // authenticated approval.
    sends_expire_at: '',
    sends_granted_by: email, // themselves
  });
  logEvent_(email, 'onboard', { senderEmail: email, detail: { action: 'register' } });
}

/**
 * ── Delegated sending ────────────────────────────────────────────────────
 *
 * The exec opens one link, lands on their own agent page (executeAs
 * USER_ACCESSING, so Google has authenticated them and the page runs as
 * them), and approves. These three functions are what that page calls.
 *
 * gateway/ is ANYONE_ANONYMOUS and therefore cannot verify the email the
 * agent asserts. The claim token is what closes that: minted by
 * admin/Delegation.gs, unguessable, delivered only to the delegator's own
 * address, matched against the row's delegator_email, and burned on use. A
 * caller without the token cannot act on a delegation at all; a caller with
 * it can only act on the one delegation it belongs to, and only once.
 *
 * Worth being precise about what a stolen token would and would not buy:
 * it could mark a delegation approved and register a sender row, but it
 * could NOT send anything. Sending requires the delegator's own OAuth grant
 * inside their own Google account, which no token can forge.
 */
/**
 * The token stays on the row after a decision rather than being overwritten.
 * Single-use is enforced by the status check in approve/deny, not by
 * destroying the key — and keeping it means "already approved" and "never
 * existed" stay distinguishable. When they were not, a link that had simply
 * been mistyped reported the same thing as one that had been used, and the
 * only available advice was "ask for a fresh one" no matter which had
 * happened.
 */
function findDelegationByToken_(token) {
  const clean = String(token || '').trim();
  if (!clean) throw new Error('Missing approval token');
  const rows = readRows_('Delegations', function (r) { return String(r.claim_token).trim() === clean; });
  if (!rows.length) {
    throw new Error('This approval link is not recognised — it looks incomplete or mistyped. '
      + 'Ask for the link to be sent again, and open it without editing it.');
  }
  return rows[0];
}

/** Checks the link belongs to whoever is actually signed in, so a forwarded link cannot be approved by the wrong person. */
function requireDelegator_(row, assertedEmail) {
  const asserted = String(assertedEmail || '').toLowerCase().trim();
  if (asserted !== row.delegator_email) {
    throw new Error('This approval was addressed to ' + row.delegator_email
      + ', but you are signed in as ' + (asserted || 'nobody') + '.');
  }
}

/** Read-only: what the exec sees before deciding. Does not burn the token. */
function lookupDelegation(token, assertedEmail) {
  const row = findDelegationByToken_(token);
  requireDelegator_(row, assertedEmail);
  return {
    id: row.id,
    requestedBy: row.requested_by,
    daysRequested: row.days_requested,
    reason: row.reason,
    status: row.status,
    createdAt: row.created_at,
  };
}

/**
 * The authorization itself. `days` is the delegator's own choice — it is NOT
 * validated against days_requested, because the whole point is that the
 * number is theirs to set. They may grant less than was asked for, and
 * routinely should.
 *
 * mode 'blanket'      — the operator may send anything for the window
 *      'per_campaign' — each campaign additionally needs their sign-off
 *                       before it sends (admin/Campaign.gs approveCampaignAsExec)
 */
function approveDelegation(token, assertedEmail, secretPlain, days, mode, displayName, timezone) {
  const row = findDelegationByToken_(token);
  requireDelegator_(row, assertedEmail);
  if (row.status !== 'pending') {
    throw new Error('This request was already ' + row.status + '. Ask for a fresh link.');
  }

  const n = Math.floor(Number(days));
  if (!isFinite(n) || n < 1 || n > 365) throw new Error('Days must be a whole number between 1 and 365');
  if (mode !== 'blanket' && mode !== 'per_campaign') throw new Error('Unknown approval mode: ' + mode);

  const email = row.delegator_email;
  const expiresAt = new Date(Date.now() + n * 24 * 60 * 60 * 1000);
  const existing = findRow_('Senders', email);

  // Upsert, not insert: an exec re-approving after a window lapses is the
  // normal case, and must not hit registerSender's "already registered" wall.
  upsertRow_('Senders', {
    email: email,
    display_name: displayName || (existing && existing.display_name) || email.split('@')[0],
    status: 'active',
    ramp_start_date: (existing && existing.ramp_start_date) || new Date(),
    daily_cap_override: (existing && existing.daily_cap_override) || '',
    timezone: timezone || (existing && existing.timezone) || 'Asia/Kolkata',
    agent_version: (existing && existing.agent_version) || '',
    // Approving is not the sender app checking in. Stamping it here made a sender whose timer never ran look alive for 30 minutes, and a
    // campaign started its test email against an app that was not running. Only a heartbeat from the app itself counts.
    last_heartbeat: (existing && existing.last_heartbeat) || '',
    secret_hash: sha256Hex_(secretPlain),
    consent_recorded_at: new Date(),
    capabilities: (existing && existing.capabilities) || null,
    sends_expire_at: expiresAt,
    sends_granted_by: email, // themselves — the only value this may ever hold on this path
  });

  // Burn the token in the same step that grants the capability.
  updateRow_('Delegations', row.id, {
    status: 'approved',
    days_approved: n,
    approval_mode: mode,
    decided_at: new Date(),
  });

  logEvent_(email, 'consent', {
    senderEmail: email,
    detail: { action: 'approve_delegation', delegationId: row.id, requestedBy: row.requested_by,
      daysRequested: row.days_requested, daysApproved: n, mode: mode },
  });

  return { email: email, days: n, mode: mode, expiresAt: expiresAt.toISOString(), requestedBy: row.requested_by };
}

/** Declining is a first-class outcome, recorded as plainly as approval. Burns the token too — a "no" should not be re-openable by clicking the link again. */
function denyDelegation(token, assertedEmail) {
  const row = findDelegationByToken_(token);
  requireDelegator_(row, assertedEmail);
  if (row.status !== 'pending') throw new Error('This request was already ' + row.status + '.');

  updateRow_('Delegations', row.id, {
    status: 'denied', decided_at: new Date(),
  });
  logEvent_(row.delegator_email, 'admin_action', {
    senderEmail: row.delegator_email,
    detail: { action: 'deny_delegation', delegationId: row.id, requestedBy: row.requested_by },
  });
  return { denied: true, requestedBy: row.requested_by };
}

/**
 * What the delegator sees about their own account: is anything live, until
 * when, how much has gone out under their name, and who is running it.
 *
 * Lending your name to someone else's outreach is only reasonable if you can
 * see what went out. Without this the delegator's only options are to trust
 * the operator completely or to trawl their own Sent folder, and the first
 * one is not a security model.
 */
function senderSelfStatus(email, secret) {
  const sender = requireSender_(email, secret);
  const state = senderState_(sender);

  const sent = readRows_('Queue', function (q) {
    return q.sender_email === email && q.status === 'sent';
  });
  let lastSentAt = null;
  sent.forEach(function (q) {
    const t = q.sent_at ? new Date(q.sent_at) : null;
    if (t && (!lastSentAt || t > lastSentAt)) lastSentAt = t;
  });

  // Who has been asking to use this name — shown so the delegator can spot an
  // operator they did not expect, rather than only the aggregate count.
  const operators = {};
  readRows_('Delegations', function (r) { return r.delegator_email === email; })
    .forEach(function (r) { operators[r.requested_by] = true; });

  return {
    canSend: state.canSend,
    expiresAt: state.expiresAt ? state.expiresAt.toISOString() : null,
    daysLeft: state.daysLeft,
    sentCount: sent.length,
    lastSentAt: lastSentAt ? lastSentAt.toISOString() : null,
    operators: Object.keys(operators),
  };
}

/**
 * Campaigns waiting on this sender's sign-off, with enough substance to
 * actually judge them: the real subject, the fully rendered body, and who it
 * is going to.
 *
 * "Show me each campaign first" is worthless as a checkbox. Someone who chose
 * that option wants to proof-read what will be published under their name —
 * so returning "campaign c47 is pending, approve y/n" would technically honour
 * the setting while defeating its entire purpose. The rendering here goes
 * through the same render_() the live send uses, so what they read is what
 * will go out, not an approximation of it.
 */
function pendingCampaignsForSender(email, secret) {
  requireSender_(email, secret);

  // A delegator on blanket approval is not shown a queue of things to tick — except for a campaign
  // whose approval_policy says each sender must approve it (see shared/Approval.gs).
  const asksToReview = readRows_('Delegations', function (d) {
    return d.delegator_email === email && d.status === 'approved' && d.approval_mode === 'per_campaign';
  }).length > 0;

  // Shown while THIS sender has not decided — not while the campaign as a whole
  // has "some" approval, which hid it from everyone else in a multi-sender pool.
  const campaigns = readRows_('Campaigns', function (c) {
    if (isClosedCampaignStatus_(c.status)) return false;
    if (String(c.sender_pool || '').split(',').indexOf(email) === -1) return false;
    const mine = approvalStateFromData_(c, approvalInputsFor_(c)).perSender
      .filter(function (p) { return p.email === email; })[0];
    return !!mine && mine.state === 'waiting';
  });

  // Someone on a standing blanket approval is shown a queue only when a campaign needs THEIR explicit yes
  // (a self-serve member's campaign always does); otherwise the queue stays empty for them, as before.
  return {
    wantsReview: asksToReview || campaigns.length > 0,
    campaigns: campaigns.map(function (c) {
      const recipients = readRows_('Recipients', function (r) { return r.campaign_id === c.id; });
      const sample = recipients[0] || {
        first_name: 'Sam', last_name: 'Prospect', company: 'Example Corp',
        title: 'VP Engineering', custom: {},
      };
      let preview = { html: '', subject: c.subject, error: '' };
      try {
        const rendered = render_(c.body_source, sample,
          { unsubscribe: email.split('@')[0] + '+unsub@' + email.split('@')[1] },
          { preheader: c.preheader });
        preview.html = rendered.html;
        preview.subject = applyMerge_(c.subject,
          mergeDataForRecipient_(sample, {}), { escape: false });
      } catch (e) {
        preview.error = 'This campaign does not currently render: ' + e.message;
      }
      return {
        id: c.id,
        name: c.name,
        createdBy: c.created_by,
        subject: preview.subject,
        html: preview.html,
        renderError: preview.error,
        // The sender approves the file along with the words: name and size, or null.
        attachment: attachmentMeta_(c),
        recipientCount: recipients.length,
        // A sample, not the list. Enough to see who this is aimed at without
        // turning an approval page into a data export.
        recipientSample: recipients.slice(0, 8).map(function (r) {
          return { email: r.email, company: r.company || '', title: r.title || '' };
        }),
      };
    }),
  };
}

/**
 * The sender's own decision on one campaign. Recorded against their
 * authenticated identity, exactly like the delegation approval it descends
 * from — an operator cannot make this call on their behalf.
 */
function decideCampaignAsSender(email, secret, campaignId, approve, note) {
  requireSender_(email, secret);
  const c = findRow_('Campaigns', campaignId);
  if (!c) throw new Error('No such campaign: ' + campaignId);
  if (String(c.sender_pool || '').split(',').indexOf(email) === -1) {
    throw new Error('This campaign does not send under your name');
  }
  if (isClosedCampaignStatus_(c.status)) throw new Error('This campaign is ' + c.status + ' — there is nothing left to decide');
  const mine = approvalStateFromData_(c, approvalInputsFor_(c)).perSender
    .filter(function (p) { return p.email === email; })[0];
  if (mine && mine.state === 'approved') throw new Error('You have already approved this campaign');

  if (approve) {
    recordCampaignApproval_(campaignId, email, 'approved', email);
  } else {
    recordCampaignApproval_(campaignId, email, 'rejected', email);
    // Refusal halts it outright rather than leaving it pending, so a "no"
    // cannot be quietly waited out until someone else approves.
    updateRow_('Campaigns', campaignId, { status: 'halted' });
  }
  logEvent_(email, approve ? 'consent' : 'halt', {
    campaignId: campaignId, senderEmail: email,
    detail: { action: approve ? 'exec_approve_campaign' : 'exec_reject_campaign', note: note || '' },
  });
  return { approved: !!approve, campaignId: campaignId };
}

/**
 * Lets the delegator stop everything themselves, from their own page, with no
 * admin in the loop. Authenticated by the sender secret their own agent holds
 * — no claim token needed, since the token is long since burned by the time
 * they might want this.
 */
function revokeOwnDelegation(email, secret) {
  requireSender_(email, secret);
  updateRow_('Senders', email, { sends_expire_at: new Date(0), status: 'revoked' });
  readRows_('Delegations', function (r) { return r.delegator_email === email && r.status === 'approved'; })
    .forEach(function (r) {
      updateRow_('Delegations', r.id, { status: 'revoked', revoked_by: email, revoked_at: new Date() });
    });
  logEvent_(email, 'revoke', { senderEmail: email, detail: { action: 'revoke_own_delegation' } });
  return { revoked: true };
}

/** True once a time-boxed sending grant has lapsed. Blank sends_expire_at means permanent — never expires. */

/**
 * capabilities is what the agent reports it can actually do right now
 * (agent/Diagnostics.gs currentCapabilities_) — notably whether the Gmail API
 * is reachable, which determines whether reply/bounce detection works at all.
 * Stored so an admin can see a degraded sender in the Sheet rather than
 * inferring it from missing Signals rows.
 */
function heartbeat(email, secret, agentVersion, capabilities) {
  const sender = requireSender_(email, secret);
  updateRow_('Senders', email, {
    last_heartbeat: new Date(),
    agent_version: agentVersion,
    capabilities: capabilities || null,
  });
  // 'expired' is derived, not stored — a time-boxed grant lapsing shouldn't
  // require a write to flip a status column, and the agent needs to see it
  // reflected the moment the clock passes expires_at, not on whatever cadence
  // something else might re-check the Sheet.
  const status = senderState_(sender).agentStatus;
  return { killSwitch: isKillSwitchOn_(), status: status };
}

/**
 * Seed sends go to our own test mailboxes, not to prospects. They are queued
 * with a synthetic recipient id rather than a Recipients row, because there is
 * no prospect to record — which means every lookup path has to know about them
 * explicitly. (It didn't, originally: pollDueJobs looked the id up in
 * Recipients, got null, and silently dropped the job, so seed sends were
 * queued and never delivered.)
 */
// SEED_PREFIX, TEST_PREFIX, TEST_CAMPAIGN_STATUS and the isSeed/isTest helpers
// live in shared/Config.gs — see the note there.

/** Neither seed nor test is a prospect touch, so neither consumes the cap or waits for the window. */
function isSyntheticRecipientId_(recipientId) {
  return isSeedRecipientId_(recipientId) || isTestRecipientId_(recipientId);
}

/**
 * A seed send still has to exercise the real merge path, so it carries the
 * same placeholder values the admin console's preview uses — if a merge tag
 * would break for a prospect, it breaks here too, which is the point.
 */
function syntheticSeedRecipient_(recipientId, campaignId) {
  // A campaign's own test emails show what a real recipient will see: they take the name, company and fields of the
  // campaign's first real person (the mail still goes only to our seed inbox). Only when there is nobody yet — or for a
  // one-off test send, which has no list — do they fall back to the placeholder "Sam".
  const first = campaignId ? readRows_('Recipients', function (r) { return r.campaign_id === campaignId; })[0] : null;
  return {
    id: recipientId,
    campaign_id: '',
    // Strip whichever prefix this is — 'seed:' and 'test:' are the same
    // length, but slicing a hard-coded one would silently mangle the address
    // if that ever stops being true.
    email: recipientId.slice(recipientId.indexOf(':') + 1),
    first_name: first ? first.first_name : 'Sam',
    last_name: first ? first.last_name : 'Prospect',
    company: first ? first.company : 'Example Corp',
    title: first ? first.title : 'VP Engineering',
    recipient_tz: '',
    custom: first ? (first.custom || {}) : {},
    assigned_sender: '',
    status: 'queued',
    status_reason: '',
  };
}

/** Prospect touches only — seed sends to our own mailboxes must not consume the outreach cap. */
function sentTodayCountFor_(senderRow) {
  const todayLocal = formatInZoneViaUtilities_(new Date(), senderRow.timezone).slice(0, 10);
  return readRows_('Queue', function (q) {
    if (q.sender_email !== senderRow.email || q.status !== 'sent' || !q.sent_at) return false;
    if (isSyntheticRecipientId_(q.recipient_id)) return false;
    return formatInZoneViaUtilities_(new Date(q.sent_at), senderRow.timezone).slice(0, 10) === todayLocal;
  }).length;
}

/** When this sender's most recent prospect email went out (0 if never). Seeds and one-off tests do not count. */
function lastProspectSentAt_(senderRow) {
  let last = 0;
  readRows_('Queue', function (q) {
    if (q.sender_email !== senderRow.email || q.status !== 'sent' || !q.sent_at) return false;
    if (isSyntheticRecipientId_(q.recipient_id)) return false;
    const t = new Date(q.sent_at).getTime();
    if (t > last) last = t;
    return false;
  });
  return last;
}

/**
 * How many prospect emails one check-in may be handed: none inside the minimum gap, otherwise the per-check-in limit.
 * A campaign with its own "minutes between emails" is paced by that number instead: one email, once that long has
 * passed since this sender's last one. Check-ins do not land on the exact second, so it is allowed 30 seconds early;
 * without that a 2-minute setting would in practice send every 3.
 */
function pacedHandout_(lastSentMs, now, capToday, intervalMinutes) {
  const interval = Math.floor(Number(intervalMinutes)) || 0;
  if (interval >= 1) {
    return lastSentMs && (now.getTime() - lastSentMs) < interval * 60000 - 30000 ? 0 : 1;
  }
  if (lastSentMs && (now.getTime() - lastSentMs) < GOVERNANCE.minSendGapMinutes * 60000) return 0;
  // One per check-in covers the normal limits (up to 20 a day) many times over. A sender an admin has raised
  // (up to 200 a day) is handed 2 or 3, which the sender's app then sends with a pause between them.
  return Math.max(GOVERNANCE.maxProspectSendsPerPoll, Math.ceil((Number(capToday) || 0) / GOVERNANCE.checkInsPerWindow));
}

/**
 * Returns due jobs, hard-capped to what's left of today's allowance
 * (remainingCapToday_) so a backlog from downtime can never be sent as a
 * burst. Returns [] outright if the kill switch is on or the sender isn't active.
 */
function pollDueJobs(email, secret) {
  const sender = requireSender_(email, secret);
  if (isKillSwitchOn_()) return [];
  // Active, inside the window the delegator approved (see approveDelegation), and an account that may take part at all.
  if (!senderState_(sender).canSend) return [];

  const capToday = capForSenderToday_(sender.ramp_start_date, new Date(), DAILY_CAP_RAMP, sender.daily_cap_override || null);
  const sentToday = sentTodayCountFor_(sender);
  const allowance = remainingCapToday_(capToday, sentToday);
  if (allowance <= 0) return [];

  const now = new Date();
  // Pacing. The daily cap alone lets a backlog go out as one burst: if a sender's app was off all morning, or the
  // slots were already in the past, every overdue email used to be handed over in a single poll and left seconds
  // apart (the first live test sent six in 19 seconds). So one check-in is handed only a few prospect emails, and
  // none at all if this sender's last one went out too recently. The rest stay pending for the next check-ins.
  const due = readRows_('Queue', function (q) {
    return q.sender_email === email && q.status === 'pending' && new Date(q.due_at_utc) <= now;
  }).sort(function (a, b) { return new Date(a.due_at_utc) - new Date(b.due_at_utc); });
  // The pace is the next waiting email's campaign's own, when that campaign has one.
  const nextProspect = due.filter(function (q) { return !isSyntheticRecipientId_(q.recipient_id); })[0];
  const nextCampaign = nextProspect ? findRow_('Campaigns', nextProspect.campaign_id) : null;
  const prospectLimit = Math.min(allowance,
    pacedHandout_(lastProspectSentAt_(sender), now, capToday, nextCampaign ? nextCampaign.interval_minutes : ''));

  // Neither seeds nor test sends are prospect touches: both bypass the daily
  // allowance and, on the agent side, the send window — a render check or a
  // test to a known address at 9pm harms nobody, and making one wait until
  // tomorrow morning would make verifying anything impractical.
  // Eligibility is decided BEFORE the allowance is applied. Slicing first meant
  // rows that were then dropped (suppressed recipient, halted campaign) still
  // used up the sender's allowance and stayed at the head of the queue — so a
  // few ineligible rows could starve every real send behind them, forever.
  const eligible = [];
  let prospectsTaken = 0;
  for (let i = 0; i < due.length; i++) {
    const q = due[i];
    const isSynthetic = isSyntheticRecipientId_(q.recipient_id);
    if (!isSynthetic && prospectsTaken >= prospectLimit) continue; // synthetic rows still pass
    const job = hydrateDueJob_(q);
    if (!job) continue;
    if (!isSynthetic) prospectsTaken++;
    eligible.push(job);
  }

  // Whether this sender's prospect mail may carry the pixel / tracked links right now. Worked out once per check-in,
  // and only when there is prospect mail to hand out. Seeds and tests are untouched (they never get a tracking id).
  const guard = eligible.some(function (j) { return !isSyntheticRecipientId_(j.q.recipient_id); })
    ? pixelGuard_(sender, now) : null;

  return eligible.map(function (job) {
    const q = job.q;
    const isSynthetic = isSyntheticRecipientId_(q.recipient_id);
    const recipient = job.recipient;
    const campaign = guard && !isSynthetic ? guardedCampaign_(job.campaign, guard) : job.campaign;

    // Minted at hand-out, not at queue time, and persisted so an open weeks
    // later still resolves. Generated here rather than on the agent because
    // the tracking endpoint has to look it up centrally — an id the agent
    // invented and never reported would record nothing.
    const wantTracking = campaignTracking_(campaign);
    let trackingId = q.tracking_id;
    if (!trackingId && (wantTracking.opens || wantTracking.clicks) && !isSynthetic) {
      trackingId = newTrackingId_();
      updateRow_('Queue', q.id, { tracking_id: trackingId });
    }

    return {
      queueId: q.id,
      campaign: campaign,
      recipient: recipient,
      idempotencyKey: q.idempotency_key,
      senderDisplayName: sender.display_name,
      skipSendWindow: isSynthetic,
      trackingId: trackingId || '',
    };
  });
}

/**
 * Resolves one due Queue row to everything the agent needs, or null if it must
 * not go out right now. A suppressed prospect's row is cancelled rather than
 * left to be re-checked on every poll; a halted, paused or finished campaign's
 * rows are left pending so a resume picks them up.
 */
function hydrateDueJob_(q) {
  const campaign = findRow_('Campaigns', q.campaign_id);
  if (!campaign) return null;
  const isSynthetic = isSyntheticRecipientId_(q.recipient_id);
  // A test send's own campaign carries status 'test', which is by definition
  // sendable; everything else must be live.
  if (campaign.status !== TEST_CAMPAIGN_STATUS
    && (isClosedCampaignStatus_(campaign.status) || campaign.status === CAMPAIGN_STATUS.paused)) return null;

  const recipient = isSynthetic ? syntheticSeedRecipient_(q.recipient_id, isSeedRecipientId_(q.recipient_id) ? q.campaign_id : '') : findRow_('Recipients', q.recipient_id);
  if (!recipient) return null;

  // Suppression is skipped ONLY for seeds, which go to SEED_MAILBOXES — a
  // fixed list of our own inboxes. A test send goes wherever the operator
  // typed, so it is checked exactly like a real send: someone who has
  // unsubscribed must not receive mail because it was labelled a test.
  if (!isSeedRecipientId_(q.recipient_id)
    && (recipient.status === 'suppressed' || isSuppressed_(recipient.email))) {
    updateRowAt_('Queue', q._row, { status: 'cancelled', error: 'suppressed' });
    return null;
  }
  return { q: q, recipient: recipient, campaign: campaign };
}

/**
 * The file a campaign is sent with, for a sender's app to add to the email it builds. Only a sender who has mail
 * queued for that campaign may fetch it: proving who you are is not enough to read another campaign's file.
 */
function fetchAttachment(email, secret, campaignId) {
  requireSender_(email, secret);
  const campaign = findRow_('Campaigns', campaignId);
  if (!campaign) throw new Error('No such campaign: ' + campaignId);
  const mine = readRows_('Queue', function (q) { return q.campaign_id === campaignId && q.sender_email === email; }).length > 0;
  if (!mine) throw new Error('Campaign ' + campaignId + ' has no mail queued for ' + email);
  return readAttachment_(campaign);
}

function reportSent(email, secret, queueId, gmailMessageId) {
  requireSender_(email, secret);
  const q = findRow_('Queue', queueId);
  if (!q) throw new Error('No such queue row: ' + queueId);
  // A sender may only report on its own jobs. requireSender_ proves who is
  // calling, not that this row is theirs.
  if (q.sender_email !== email) throw new Error('Queue row ' + queueId + ' does not belong to ' + email);
  if (q.status === 'sent') return; // idempotent — already recorded, agent retried the report
  updateRowAt_('Queue', q._row, { status: 'sent', sent_at: new Date(), sent_message_id: gmailMessageId });
  // Seed rows have no Recipients row to update — updateRow_ would throw.
  // And only a recipient still waiting is moved to 'sent': a reply, bounce or
  // unsubscribe that landed before this report must not be written over.
  if (!isSyntheticRecipientId_(q.recipient_id)) {
    const r = findRow_('Recipients', q.recipient_id);
    if (r && (r.status === 'queued' || r.status === 'scheduled' || r.status === 'failed')) {
      updateRow_('Recipients', q.recipient_id, { status: 'sent' });
    }
  }
  logEvent_(email, 'send', { campaignId: q.campaign_id, recipientId: q.recipient_id, senderEmail: email, detail: { queueId: queueId } });
}

/**
 * Cancels every still-pending Queue row for one recipient (used on reply/unsub).
 * A no-op today beyond a single row, since v1 schedules one Queue row per
 * Recipient — kept general so it's already correct once multi-touch
 * sequences exist (docs/BUILD_ORDER.md notes this as a known v1 scope gap).
 */
function cancelPendingQueueForRecipient_(recipientId, reason) {
  readRows_('Queue', function (q) { return q.recipient_id === recipientId && q.status === 'pending'; })
    .forEach(function (q) { updateRowAt_('Queue', q._row, { status: 'cancelled', error: reason }); });
}

/** Suppression is global (docs/SCHEMA.md) — cancels pending sends to this email across every campaign, not just the one it came from. */
function cancelPendingQueueForEmail_(email, reason) {
  const recipientRows = readRows_('Recipients', function (r) { return r.email === email; });
  recipientRows.forEach(function (r) { cancelPendingQueueForRecipient_(r.id, reason); });
}

function findRecipientByRfcMessageId_(rfcMessageId) {
  if (!rfcMessageId) return null;
  const q = readRows_('Queue', function (row) { return row.sent_message_id === rfcMessageId; })[0];
  if (!q) return null;
  return findRow_('Recipients', q.recipient_id);
}

/**
 * Who a reply is from. In-Reply-To is tried first. It misses when the person answered the test copy of the campaign
 * (a seed row has no Recipients row), answered from a mail client that drops the header, or wrote a fresh email to the
 * Reply-To address. So the fallback is the From address: the newest email this sender sent to that address. That is
 * safe because the Reply-To address (name+o@) is used for nothing but campaign mail, so anything arriving there from
 * a person we emailed is an answer to it.
 */
function findRecipientForReply_(senderEmail, sig) {
  const byId = findRecipientByRfcMessageId_(sig.in_reply_to);
  if (byId) return byId;
  const from = String(sig.from_header || '').trim().toLowerCase();
  if (!from) return null;
  const people = {};
  readRows_('Recipients', function (r) { return String(r.email).trim().toLowerCase() === from; })
    .forEach(function (r) { people[r.id] = r; });
  let newest = null;
  readRows_('Queue', function (q) {
    return q.sender_email === senderEmail && q.status === 'sent' && q.sent_at && !!people[q.recipient_id];
  }).forEach(function (q) {
    if (!newest || new Date(q.sent_at).getTime() > new Date(newest.sent_at).getTime()) newest = q;
  });
  return newest ? people[newest.recipient_id] : null;
}

/**
 * How many of this sender's recent mail bounced. A bounce comes back hours after the send, often the next morning, so a
 * "today's bounces over today's sends" ratio is wrong both ways: it misses the overnight bounce and it blames a quiet
 * day. This looks at the last GOVERNANCE.bounceWindowDays days, and at nothing older than the last time a person resumed
 * the sender.
 *
 * Only bounces of mail this tool sent count, and each bounced email counts once. The Outreach/Bounces filter catches
 * every bounce notice in the sender's inbox, including ones for mail they sent by hand, and one bounced email often
 * brings two notices. Counting those raw paused a sender whose campaign had no bounce at all (2 notices about one
 * personal email read as "2 of the last 53 bounced").
 */
function recentBounceStats_(senderEmail, now) {
  const since = Math.max(now.getTime() - GOVERNANCE.bounceWindowDays * 864e5, bounceBaselineMs_(senderEmail));
  const sent = readRows_('Queue', function (q) {
    return q.sender_email === senderEmail && q.status === 'sent' && q.sent_at && new Date(q.sent_at).getTime() >= since
      && !isSyntheticRecipientId_(q.recipient_id);
  }).length;
  const bouncedEmails = {};
  readRows_('Signals', function (g) {
    if (g.sender_email !== senderEmail || g.kind !== 'bounce' || !g.ts || new Date(g.ts).getTime() < since) return false;
    if (!g.matched_recipient_id) return false;
    bouncedEmails[g.in_reply_to || g.matched_recipient_id] = true;
    return false;
  });
  const bounced = Object.keys(bouncedEmails).length;
  return { sent: sent, bounced: bounced, rate: sent > 0 ? (bounced / sent) * 100 : 0, sinceMs: since };
}

/**
 * The facts pixelGuardDecision_ (shared/PixelGuard.gs) needs for one sender. The bounce figures read Queue and Signals,
 * so they are kept for 30 minutes rather than worked out on every check-in; a failure to read anything here means
 * "no rule fires", never "stop sending".
 */
function pixelGuard_(sender, now) {
  let bounce = null;
  try {
    const cache = CacheService.getScriptCache();
    const key = 'pxg_bounce:' + sender.email;
    const hit = cache.get(key);
    if (hit) bounce = JSON.parse(hit);
    else { bounce = recentBounceStats_(sender.email, now); cache.put(key, JSON.stringify(bounce), 1800); }
  } catch (e) { bounce = null; }
  let health = null, blocklisted = '';
  try { health = pixelHealthRecord_(); } catch (e) { health = null; }
  try { blocklisted = pixelBlocklistRecord_().listedOn; } catch (e) { blocklisted = ''; }
  return pixelGuardDecision_({
    now: now, rampStartDate: sender.ramp_start_date, bounce: bounce, health: health, blocklisted: blocklisted,
  });
}

/** Pauses the one sender whose recent mail is bouncing too much. Everyone else keeps sending. */
function recordBounceAndCheckHalt_(senderEmail) {
  const sender = findRow_('Senders', senderEmail);
  if (!sender) return;
  const now = new Date();
  const todayLocal = formatInZoneViaUtilities_(now, sender.timezone).slice(0, 10);
  const stats = recentBounceStats_(senderEmail, now);
  const existing = readRows_('Health', function (h) { return h.date === todayLocal && h.sender_email === senderEmail; })[0];
  const sentToday = sentTodayCountFor_(sender);
  const bounced = (existing ? existing.bounced : 0) + 1;
  upsertHealth_({
    date: todayLocal, sender_email: senderEmail,
    sent: sentToday, bounced: bounced,
    replied: existing ? existing.replied : 0,
    unsubscribed: existing ? existing.unsubscribed : 0,
    bounce_rate: sentToday > 0 ? (bounced / sentToday) * 100 : 0, // that day's figure, for display; the pause rule is recentBounceStats_
    complaint_rate: existing ? existing.complaint_rate : 0,
  });
  if (stats.bounced >= GOVERNANCE.bounceMinCount && stats.sent >= GOVERNANCE.bounceMinSends
      && stats.rate > GOVERNANCE.bounceRateHaltPct) {
    const reason = stats.bounced + ' of the last ' + stats.sent + ' emails bounced (' + stats.rate.toFixed(1) + '%, limit '
      + GOVERNANCE.bounceRateHaltPct + '%)';
    pauseSender_(senderEmail, reason, 'system:bounce-rate-breach');
  }
}
/**
 * Takes one person out of play for good: never mailed again by any campaign, and nothing still queued to them goes out.
 * The suppression is written FIRST. It is the write that protects them, so if a later write fails the person is still safe
 * rather than left mailable with a half-updated row.
 */
function retireRecipient_(recipient, status, suppressionReason, source, cancelReason) {
  addSuppression_(String(recipient.email).toLowerCase(), suppressionReason, source);
  updateRow_('Recipients', recipient.id, { status: status });
  cancelPendingQueueForRecipient_(recipient.id, cancelReason);
}
/**
 * Tier B in practice: appends the header-only signal row, then reacts —
 * a reply or bounce retires that person (a global Suppression row, so no
 * later campaign mails them either, plus their pending sends cancelled),
 * bounce also feeds the circuit breaker, unsubscribe adds a permanent global
 * suppression. Never reads or
 * stores a message body (docs/SCHEMA.md Signals has no body-shaped column,
 * and test/qa.mjs asserts that structurally).
 */
function reportSignals(email, secret, signals) {
  requireSender_(email, secret);
  (signals || []).forEach(function (sig) {
    const recipient = sig.kind === 'reply' ? findRecipientForReply_(email, sig) : findRecipientByRfcMessageId_(sig.in_reply_to);
    appendRow_('Signals', {
      ts: new Date(),
      sender_email: email,
      kind: sig.kind,
      gmail_message_id: sig.gmail_message_id,
      in_reply_to: sig.in_reply_to || '',
      from_header: sig.from_header || '',
      matched_recipient_id: recipient ? recipient.id : '',
    });

    if (sig.kind === 'reply' && recipient) {
      // We cannot read the reply (the agent sees headers only), so we cannot know whether it says "stop". Treat every reply
      // as one: the person is held out of all later campaigns until an admin deletes the row on the Suppression tab.
      retireRecipient_(recipient, 'replied', 'replied', 'reply:' + email, 'recipient replied');
      logEvent_(email, 'admin_action', { recipientId: recipient.id, senderEmail: email, detail: { action: 'auto_pause_on_reply' } });
    } else if (sig.kind === 'bounce') {
      // A dead address stays dead. (Header-only detection cannot tell a full mailbox from a closed one, so both are treated as
      // dead; an admin can clear the row.)
      // A bounce of mail this tool did not send (the sender's own email) is kept as a signal but changes nothing. A second
      // notice for an email already marked bounced is not counted again.
      if (recipient && recipient.status !== 'bounced') {
        retireRecipient_(recipient, 'bounced', 'bounce', 'sender:' + email, 'bounced');
        recordBounceAndCheckHalt_(email);
      }
    } else if (sig.kind === 'unsubscribe' && sig.from_header) {
      addSuppression_(sig.from_header, 'unsubscribe', 'sender:' + email);
      cancelPendingQueueForEmail_(sig.from_header, 'unsubscribed');
    }
  });
}

function reportFailed(email, secret, queueId, errorMessage) {
  requireSender_(email, secret);
  const q = findRow_('Queue', queueId);
  if (!q) throw new Error('No such queue row: ' + queueId);
  if (q.sender_email !== email) throw new Error('Queue row ' + queueId + ' does not belong to ' + email);
  // A row that already went out (or was cancelled) must never be reopened or
  // overwritten with 'failed' — the mail exists whatever the late report says.
  if (q.status === 'sent' || q.status === 'cancelled') return;
  const attempts = (q.attempts || 0) + 1;
  if (attempts >= GOVERNANCE.maxSendAttempts) {
    updateRowAt_('Queue', q._row, { status: 'failed', attempts: attempts, error: errorMessage });
    if (!isSyntheticRecipientId_(q.recipient_id)) {
      updateRow_('Recipients', q.recipient_id, { status: 'failed', status_reason: errorMessage });
    }
  } else {
    const nextDue = new Date(Date.now() + backoffMinutes_(attempts) * 60000);
    updateRowAt_('Queue', q._row, { attempts: attempts, error: errorMessage, due_at_utc: nextDue });
  }
}

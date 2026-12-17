/**
 * The 5-minute trigger entry point (installed by agent/Onboard.gs). Every
 * tick: heartbeat + kill-switch check, poll for due jobs (already cap-limited
 * server-side), then for each job re-verify the send window independently
 * before sending — README hard rule 6, "the guard lives in the agent."
 */
function tick() {
  // getUserLock, NOT getScriptLock. One deployment now serves every delegator
  // (agent/Web.gs), and a script lock is shared across all of them — so one
  // sender's tick would block every other sender's tick, turning independent
  // agents into a single serialised queue. The thing being guarded is "don't
  // let MY next tick start while MY last one is still running", which is
  // exactly per-user.
  const lock = LockService.getUserLock();
  if (!lock.tryLock(10000)) return; // a previous tick is still running — skip, don't stack up
  try {
    const email = getMyEmail_();
    let secret = getOrCreateSecret_();

    // An agent that predates multi-tenancy holds its secret in the old
    // location, so its first call here fails authentication through no fault
    // of the operator or the sender. Recover once, silently, rather than
    // requiring every existing sender to be manually re-keyed.
    let hbRaw = callCentralRaw_('heartbeat', [email, secret, AGENT_VERSION, currentCapabilities_()]);
    if (hbRaw && !hbRaw.ok && /bad secret/i.test(String(hbRaw.error))) {
      if (adoptLegacySecretIfValid_()) {
        secret = getOrCreateSecret_();
        hbRaw = callCentralRaw_('heartbeat', [email, secret, AGENT_VERSION, currentCapabilities_()]);
      }
    }
    if (!hbRaw || !hbRaw.ok) throw new Error('Central API error (heartbeat): ' + (hbRaw && hbRaw.error));
    const hb = hbRaw.result;
    if (hb.killSwitch) { Logger.log('Kill switch on — idle.'); return; }
    if (hb.status !== 'active') { Logger.log('Sender status is ' + hb.status + ' — idle.'); return; }

    // Settle anything that went out last time but could not be recorded BEFORE
    // asking for new work — otherwise the still-pending row would be handed
    // straight back and sent a second time.
    flushUnreportedSends_(email, secret);

    const jobs = callCentral_('pollDueJobs', [email, secret]);
    // More than one prospect email in a check-in only happens for a sender whose daily limit an admin has raised.
    // They are not sent back to back: 25-50 seconds between them, so even then nothing leaves as a burst.
    let prospectsDone = 0;
    jobs.forEach(function (job) {
      if (!job.skipSendWindow && prospectsDone++ > 0) Utilities.sleep(25000 + Math.floor(Math.random() * 25000));
      processJob_(email, secret, job);
    });

    // Signals need the Gmail API. When it's unavailable the agent is still
    // fully functional for sending, so this is skipped quietly rather than
    // retried and logged as an error every five minutes forever.
    runSignals_();

    recordTickOutcome_(true, '');
  } catch (e) {
    Logger.log('tick() error: ' + e.message);
    recordTickOutcome_(false, e.message);
  } finally {
    lock.releaseLock();
  }
}

/**
 * Records the outcome of the last tick in this sender's own UserProperties,
 * so ?whoami=1 can show it.
 *
 * Logger output is only readable by whoever can open the script project —
 * which a delegator cannot, and should not have to. Without this, a tick
 * that failed every single run was indistinguishable from a trigger that had
 * never fired at all: both present as a heartbeat that stops advancing, and
 * the two need completely different fixes. That ambiguity is what made a
 * blank-email bug take this long to find.
 */
function recordTickOutcome_(ok, message) {
  try {
    const props = userProps_();
    props.setProperty('LAST_TICK_AT', new Date().toISOString());
    props.setProperty('LAST_TICK_OK', ok ? '1' : '0');
    props.setProperty('LAST_TICK_ERROR', ok ? '' : String(message || '').slice(0, 400));
  } catch (e) { /* diagnostics must never break the thing they describe */ }
}

/** What ?whoami=1 reports. Absent values mean the trigger has genuinely never run. */
function lastTickStatus_() {
  try {
    const props = userProps_();
    return {
      at: props.getProperty('LAST_TICK_AT') || '',
      ok: props.getProperty('LAST_TICK_OK') === '1',
      error: props.getProperty('LAST_TICK_ERROR') || '',
    };
  } catch (e) {
    return { at: '', ok: false, error: '' };
  }
}

/**
 * Mail that has genuinely gone out but whose report to central failed. Kept in
 * this sender's own UserProperties, keyed by queue id, until it is recorded.
 *
 * Why this exists: send and report used to share one try block, so a report
 * that threw AFTER a successful send landed in the catch, which reported the
 * job as FAILED. Central then scheduled a retry and the recipient got the same
 * email again. A send that happened is a fact; only the bookkeeping is retried.
 */
const UNREPORTED_SENDS_KEY = 'UNREPORTED_SENDS';
const UNREPORTED_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

function unreportedSends_() {
  try {
    return JSON.parse(userProps_().getProperty(UNREPORTED_SENDS_KEY) || '{}');
  } catch (e) {
    return {};
  }
}

function saveUnreportedSends_(map) {
  userProps_().setProperty(UNREPORTED_SENDS_KEY, JSON.stringify(map));
}

function flushUnreportedSends_(email, secret) {
  const map = unreportedSends_();
  const ids = Object.keys(map);
  if (!ids.length) return;
  ids.forEach(function (queueId) {
    try {
      callCentral_('reportSent', [email, secret, queueId, map[queueId].rfc || '']);
      delete map[queueId];
    } catch (e) {
      // Stop retrying one that central will never accept (row gone, wrong
      // owner) rather than failing the same call every tick forever.
      if (Date.now() - (map[queueId].at || 0) > UNREPORTED_MAX_AGE_MS) delete map[queueId];
      Logger.log('Still cannot report ' + queueId + ': ' + e.message);
    }
  });
  saveUnreportedSends_(map);
}

/**
 * The file a campaign is sent with, or null. Fetched from central once per check-in and reused for the other emails
 * of the same campaign in that check-in (a script's variables last exactly one run).
 */
const ATTACHMENTS_THIS_RUN_ = {};
function attachmentForJob_(email, secret, job) {
  const campaign = job.campaign || {};
  if (!campaign.attachment_name) return null;
  if (!ATTACHMENTS_THIS_RUN_[campaign.id]) {
    const file = callCentral_('fetchAttachment', [email, secret, campaign.id]);
    if (!file || !file.base64 || file.name !== campaign.attachment_name) throw new Error('Could not fetch the attachment "' + campaign.attachment_name + '"');
    ATTACHMENTS_THIS_RUN_[campaign.id] = file;
  }
  return ATTACHMENTS_THIS_RUN_[campaign.id];
}

function processJob_(email, secret, job) {
  // Already sent, only the report is outstanding: never send it again.
  const outstanding = unreportedSends_();
  if (outstanding[job.queueId]) {
    flushUnreportedSends_(email, secret);
    return;
  }

  let sent;
  try {
    // Independent window check: sender-mode uses this agent's own project
    // timezone (appsscript.json), recipient-mode uses the recipient's own tz.
    const timeZone = job.campaign.tz_mode === 'recipient' ? job.recipient.recipient_tz : Session.getScriptTimeZone();
    // Seed sends go to our own mailboxes to check rendering — holding one until
    // 9am tomorrow would make verifying a campaign before launch impractical,
    // and there is no prospect on the other end to disturb.
    if (!job.skipSendWindow && !isWithinSendWindow_(new Date(), timeZone, campaignSendWindow_(job.campaign), formatInZoneViaUtilities_)) {
      Logger.log('Skipping ' + job.queueId + ' — outside send window on agent-side re-check (' + timeZone + ')');
      return; // left pending; central already scheduled it inside the window, this should be rare
    }

    // render_ throws on any unresolved {{token}} — must never send a broken merge.
    // {{unsubscribe}} resolves here, not at queue time, because it's the
    // sending exec's own plus-alias rather than anything about the recipient.
    const extras = { unsubscribe: unsubscribeAddress_() };
    const rendered = render_(job.campaign.body_source, job.recipient, extras,
      { preheader: job.campaign.preheader });
    // escape:false — the subject is plain text, and an escaped one would show
    // the recipient a literal "&amp;" in their inbox list.
    const subject = applyMerge_(job.campaign.subject, mergeDataForRecipient_(job.recipient, extras),
      { escape: false });

    // sendMessage_ picks the transport (agent/Transport.gs). Under the
    // MailApp fallback rfcMessageId is '' — reply matching is impossible for
    // that send, which is why campaigns stay single-touch while the Gmail API
    // is unavailable (see docs/GCP_CONSTRAINT.md).
    // Tracking is injected here, after rendering and merging, so it operates
    // on the final HTML and cannot be mangled by a merge tag. The plain-text
    // part is deliberately left alone: rewriting bare URLs in it would show
    // the recipient a long opaque redirect where a readable address used to
    // be, and text-part clicks are not worth that.
    const want = campaignTracking_(job.campaign);
    const trackedHtml = job.trackingId
      ? applyTracking_(rendered.html, job.trackingId, CENTRAL_WEBAPP_URL,
        { trackOpens: want.opens, trackClicks: want.clicks, pixelBaseUrl: pixelBaseUrl_() })
      : rendered.html;

    sent = sendMessage_({
      fromDisplayName: job.senderDisplayName,
      fromEmail: email,
      toEmail: job.recipient.email,
      replyTo: replyToAddress_(),
      subject: subject,
      html: trackedHtml,
      text: rendered.text,
      // null for a campaign with no file. If the campaign has one and it cannot be fetched, this throws and the
      // email is reported as failed: it is never sent without the file it was approved with.
      attachment: attachmentForJob_(email, secret, job),
    });
  } catch (e) {
    // Nothing went out — this is the only place a job is reported as failed.
    try {
      callCentral_('reportFailed', [email, secret, job.queueId, String(e.message).slice(0, 500)]);
    } catch (reportErr) {
      Logger.log('Also failed to report failure for ' + job.queueId + ': ' + reportErr.message);
    }
    return;
  }

  // The mail is out. Record it; if that fails, remember it and retry the
  // report — never the send.
  try {
    callCentral_('reportSent', [email, secret, job.queueId, sent.rfcMessageId || '']);
  } catch (reportErr) {
    const map = unreportedSends_();
    map[job.queueId] = { rfc: sent.rfcMessageId || '', at: Date.now() };
    saveUnreportedSends_(map);
    Logger.log('Sent ' + job.queueId + ' but could not record it yet: ' + reportErr.message);
  }
}

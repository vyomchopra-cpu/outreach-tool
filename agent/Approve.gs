/**
 * The delegator's side of "let me send mail from your account."
 *
 * Everything here runs inside the delegator's own session — this web app is
 * executeAs USER_ACCESSING with access DOMAIN, so Google has already
 * authenticated whoever is on the page and the code runs as them, with their
 * own OAuth grant and their own UserProperties. That is what makes their
 * click a real authorization rather than a claim someone typed on their
 * behalf.
 *
 * Note the ordering constraint we cannot design away: Apps Script shows its
 * OAuth consent screen BEFORE doGet runs, so a delegator meets a permission
 * prompt before our page can explain itself. admin/Delegation.gs's
 * delegationInviteText exists to get the explanation there first. The page
 * below then re-states it plainly and makes clear that consenting has not
 * yet authorized anything to send.
 */

/**
 * Whether this visitor's Google account has actually granted everything the
 * page will need, and if not, the URL that fixes it.
 *
 * Needed because of an Apps Script behaviour that produces a genuinely
 * stuck user: once an account holds ANY grant for a script, opening the web
 * app does not re-prompt for scopes it is missing. doGet runs, the page
 * renders, and the first call needing the absent scope throws
 * "You do not have permission to call UrlFetchApp.fetch" at runtime.
 *
 * The instinct is to tell the person to remove the app at
 * myaccount.google.com/permissions and start over. That was tried and does
 * not reliably work — the entry is not always there to remove, and on a
 * managed device the account screens themselves can be restricted. Google's
 * own answer is getAuthorizationUrl(): a link that requests exactly the
 * missing scopes, with no revoking and no settings to change. Send them
 * there instead of asking them to dismantle anything.
 *
 * Deliberately defensive: if this check cannot run, it reports "not
 * required" rather than throwing, so a diagnostic never becomes the thing
 * that blocks an approval.
 */
function getAuthStatus() {
  try {
    const info = ScriptApp.getAuthorizationInfo(ScriptApp.AuthMode.FULL);
    const required = info.getAuthorizationStatus() === ScriptApp.AuthorizationStatus.REQUIRED;
    return { required: required, authUrl: required ? info.getAuthorizationUrl() : null };
  } catch (e) {
    return { required: false, authUrl: null, checkFailed: String(e && e.message || e) };
  }
}

/**
 * How many poll triggers THIS user owns on this script. Zero after an
 * approval means the sender is registered but will never poll, so it looks
 * active centrally while doing nothing — the single most confusing state
 * this system can be in, and worth surfacing everywhere it can be.
 */
function countMyTickTriggers_() {
  try {
    return ScriptApp.getProjectTriggers()
      .filter(function (t) { return t.getHandlerFunction() === 'tick'; }).length;
  } catch (e) {
    return 0;
  }
}

/** Length plus both ends — enough to compare two tokens across a phone screen and a console, without printing a live credential in full. */
function tokenFingerprint_(token) {
  const t = String(token || '');
  if (!t) return '(empty)';
  return t.length + ' chars, ' + t.slice(0, 6) + '…' + t.slice(-6);
}

/**
 * Which screen the invite link shows. The link stays in the inbox, so it gets opened again: once a request has been decided the
 * page must say so (and offer to stop it), never put the same question to the person a second time. Pure, so it is tested directly.
 *   self = getMyDelegationStatus(): { canSend, expiresAt, daysLeft }
 */
function approvalViewFor_(delegationStatus, self) {
  if (delegationStatus === 'pending') return { view: 'ask' };
  if (delegationStatus === 'approved') {
    if (self && self.canSend) return { view: 'approved', expiresAt: self.expiresAt, daysLeft: self.daysLeft };
    return { view: 'closed', title: 'This approval has ended',
      text: 'The days you approved are over, so nothing can be sent under your name. If you want to approve again, ask for a fresh link.' };
  }
  if (delegationStatus === 'denied') {
    return { view: 'closed', title: 'Declined', text: 'You declined this request earlier, so nothing can be sent under your name. You can close this page.' };
  }
  return { view: 'closed', title: 'Stopped',
    text: 'This approval was stopped, so nothing can be sent under your name. If you want to approve again, ask for a fresh link.' };
}

/** What the page needs on first paint. Read-only — opening the link decides nothing. */
function getDelegationForApproval(token) {
  const email = getMyEmail_();
  let info;
  try {
    info = callCentral_('lookupDelegation', [token, email]);
  } catch (e) {
    // "Not recognised" is unactionable without knowing what actually
    // arrived — the token can be corrupted anywhere between the console,
    // a messaging app, the address bar, and this page's own templating.
    // The fingerprint makes that comparison possible in one glance.
    if (/not recognised/i.test(String(e.message))) {
      throw new Error(e.message + ' [received: ' + tokenFingerprint_(token) + ']');
    }
    throw e;
  }
  return {
    page: approvalViewFor_(info.status, info.status === 'approved' ? getMyDelegationStatus() : null),
    myEmail: email,
    suggestedName: prettyNameFromEmail_(email),
    requestedBy: info.requestedBy,
    requestedByName: prettyNameFromEmail_(info.requestedBy),
    daysRequested: info.daysRequested,
    reason: info.reason,
    status: info.status,
  };
}

/** "chaitanya.pandey@moveinsync.com" -> "Chaitanya Pandey". Only ever a suggestion; the delegator can correct it before approving. */
function prettyNameFromEmail_(email) {
  return String(email || '').split('@')[0].split(/[._-]+/)
    .filter(function (p) { return p; })
    .map(function (p) { return p.charAt(0).toUpperCase() + p.slice(1); })
    .join(' ');
}

/**
 * The approval. Order matters: register centrally FIRST, and only start the
 * local send trigger once that has succeeded. A trigger running against a
 * sender row that was never written would poll, fail to authenticate, and
 * bury the real error in trigger-execution logs where the delegator would
 * never see it — whereas a failure here surfaces on the page in front of
 * them, which is where a failure belongs.
 */
function approveDelegationFromPage(token, days, mode, displayName, timezone) {
  const email = getMyEmail_();
  if (!isAllowedAgentUser_(email)) throw new Error('This account is not set up to use this tool: ' + (email || 'unknown'));
  const secret = getOrCreateSecret_();

  const result = callCentral_('approveDelegation', [
    token, email, secret, days, mode,
    displayName || prettyNameFromEmail_(email),
    timezone || Session.getScriptTimeZone(),
  ]);

  // The central approval above has already happened and cannot be unwound
  // from here. So a trigger failure must be REPORTED, not thrown: throwing
  // would show the delegator an error for something that did succeed, while
  // leaving them registered as an active sender whose agent never polls —
  // which is precisely the state that produced a live-looking sender with no
  // heartbeat and no explanation anywhere.
  let trigger = 'created';
  let triggerError = '';
  try {
    ensureAgentTrigger_();
    if (!countMyTickTriggers_()) {
      trigger = 'missing';
      triggerError = 'The trigger was created without error but is not present afterwards.';
    }
  } catch (e) {
    trigger = 'failed';
    triggerError = String(e && e.message || e);
  }

  // Filters only sort incoming replies — sending already works without them,
  // so this must never be able to fail the approval the delegator just made.
  let filters = 'manual setup required';
  try {
    ensureLabelsAndFilters_();
    filters = 'created automatically';
  } catch (e) {
    filters = isApiNotEnabledError_(e) ? 'manual setup required' : 'failed: ' + e.message;
  }

  return {
    trigger: trigger,
    triggerError: triggerError,
    email: result.email,
    days: result.days,
    mode: result.mode,
    expiresAt: result.expiresAt,
    requestedByName: prettyNameFromEmail_(result.requestedBy),
    filters: filters,
    filterSpec: manualFilterSpec_(),
  };
}

function denyDelegationFromPage(token) {
  const email = getMyEmail_();
  const result = callCentral_('denyDelegation', [token, email]);
  return { requestedByName: prettyNameFromEmail_(result.requestedBy) };
}

/** Campaigns awaiting this person's proof-read, fully rendered. Empty for anyone on blanket approval. */
function getMyPendingCampaigns() {
  try {
    return callCentral_('pendingCampaignsForSender', [getMyEmail_(), getOrCreateSecret_()]);
  } catch (e) {
    // Never let this break the dashboard — someone who has not approved
    // anything yet has no sender row, which is not an error condition.
    return { wantsReview: false, campaigns: [], error: String(e && e.message || e) };
  }
}

function decideMyCampaign(campaignId, approve, note) {
  return callCentral_('decideCampaignAsSender',
    [getMyEmail_(), getOrCreateSecret_(), campaignId, !!approve, note || '']);
}

/** Instant, unilateral, no admin involvement — the promise made in docs/EXEC_CONSENT.md, reachable from the delegator's own page. */
function revokeMyDelegation() {
  const email = getMyEmail_();
  callCentral_('revokeOwnDelegation', [email, getOrCreateSecret_()]);
  disconnectSender();
  return { revoked: email };
}

/**
 * Everything the delegator's own dashboard shows: am I lending my name right
 * now, until when, how much has gone out, who is sending it, and how to sort
 * the replies.
 *
 * Never throws for the ordinary case of "not a sender". Someone who has never
 * approved anything, or whose window has ended, is not an error — they are the
 * majority of people who will ever open this page, and an exception screen
 * would be both alarming and wrong.
 */
function getMyDelegationStatus() {
  const email = getMyEmail_();
  const base = {
    myEmail: email,
    registered: false,
    canSend: false,
    expiresAt: null, daysLeft: null,
    sentCount: 0, lastSentAt: null, operators: [],
    replyToAddress: replyToAddress_(),
    filterSpec: manualFilterSpec_(),
    error: '',
  };

  let status;
  try {
    status = callCentral_('senderSelfStatus', [email, getOrCreateSecret_()]);
  } catch (e) {
    const msg = String(e && e.message || e);
    // "Unknown sender" is the normal never-approved case, not a failure.
    if (!/unknown sender/i.test(msg)) base.error = msg;
    return base;
  }

  base.registered = true;
  base.canSend = status.canSend;
  base.expiresAt = status.expiresAt;
  base.daysLeft = status.daysLeft;
  base.sentCount = status.sentCount;
  base.lastSentAt = status.lastSentAt;
  base.operators = status.operators || [];
  return base;
}

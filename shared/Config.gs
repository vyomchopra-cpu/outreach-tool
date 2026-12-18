/**
 * Shared config, synced verbatim into both admin/ and agent/ Apps Script projects.
 * There is no build step yet — copy-paste on change, and grep both projects
 * before assuming they still match. (Revisit once clasp multi-project push is set up.)
 */

// Pilot pool. Grows by adding rows here — no code changes elsewhere should be needed.
const SENDER_POOL = [
  { email: 'vyom.chopra@moveinsync.com', displayName: 'Vyom Chopra' },
];

const SEND_WINDOW = { startHour: 9, endHour: 17 }; // sender/recipient-local per Campaigns.tz_mode

// Daily cap ramp, keyed by days since Senders.ramp_start_date. Never exceeds 20.
const DAILY_CAP_RAMP = [
  { afterDays: 0, cap: 10 },
  { afterDays: 7, cap: 15 },
  { afterDays: 14, cap: 20 },
];

const GOVERNANCE = {
  bounceRateHaltPct: 3.0,
  // The bounce rule looks at a sender's last few days, not at "today": a bounce comes back hours after the send, so a
  // same-day ratio is wrong in both directions. One stray bounce is noise; it takes this many, over this many sends.
  bounceWindowDays: 7,
  bounceMinSends: 10,
  bounceMinCount: 2,
  // Pacing at hand-out: a sender's app checks in about every 5 minutes and is handed at most this many prospect
  // emails each time, and none if its last one left less than the gap ago. Overdue mail drains one check-in at a
  // time instead of leaving in a burst.
  maxProspectSendsPerPoll: 1,
  minSendGapMinutes: 4,
  // The ramp (10 -> 15 -> 20 a day) is what a sender gets by default. Only an admin can set a different daily
  // limit for one sender (Senders.daily_cap_override), and never above this.
  maxDailyCapOverride: 200,
  // About how many check-ins a sender's app makes in one 9-5 window, with slack for missed ones. A sender whose
  // daily limit is above this is handed more than one email per check-in, or the day's limit could never be reached.
  checkInsPerWindow: 80,
  complaintRateHaltPct: 0.1,
  agentStaleMinutes: 30,
  seedSendMaxAgeHours: 24,
  maxSendAttempts: 3,
};

// When the open pixel (and tracked links) are left out of a send, to keep tracking from costing inbox placement.
// Decided by the gateway at hand-out (pixelGuard_ in gateway/AgentApi.gs), so every agent version obeys it.
const PIXEL_GUARD = {
  // A new sender sends plain mail for this many days from Senders.ramp_start_date (0 = no warm-up rule).
  warmupDays: 7,
  // A sender whose recent bounce rate is above this sends plain mail, before the bounce rule pauses it at
  // GOVERNANCE.bounceRateHaltPct. Same window and minimums as that rule.
  bounceRatePct: 2.0,
  // The health check (every 15 minutes) records whether the pixel host answers with an image. A failure newer than
  // this leaves the pixel out; an old or missing result changes nothing.
  healthMaxAgeMinutes: 45,
  // How often the domain in the pixel address is looked up on public blocklists. Listed = no pixel, no tracked links.
  blocklistCheckHours: 24,
};

const MAX_HTML_BYTES = 102 * 1024; // Gmail clips above this — hard preflight fail

/**
 * Where seed (pre-launch render check) sends go. Pilot starts with the admin's
 * own mailbox; the point of a matrix is catching client-specific rendering
 * breakage, so add real Outlook desktop / Apple Mail / mobile addresses before
 * any campaign whose look actually matters. Seed sends bypass the daily cap
 * and the send window (gateway/AgentApi.gs) — they go to us, not to prospects.
 */
const SEED_MAILBOXES = [
  'vyom.chopra@moveinsync.com',
  // 'vyom2724@gmail.com',         // Gmail web, a personal account — switched off with the rest of the outside test access
  // 'seed-outlook-desktop@...',   // the Word rendering engine — the usual culprit
  // 'seed-apple-mail@...',
  // 'seed-gmail-mobile@...',
];

const REPLY_TO_DOMAIN = 'moveinsync.com';

/**
 * Addresses OUTSIDE REPLY_TO_DOMAIN that may act as a delegator. Empty means
 * the feature is off and only @REPLY_TO_DOMAIN accounts can do anything.
 *
 * This exists for one specific, temporary job: proving the approval flow
 * works at all. When a delegator inside the domain fails, there is no way to
 * tell a bug in our code apart from a Workspace policy blocking the app —
 * both look identical from the outside. Running the identical flow on a
 * personal Google account, which no corporate policy touches, separates the
 * two in about a minute.
 *
 * The cost is real and should be understood rather than waved through: the
 * agent web app has to be deployed access:ANYONE for a non-domain account to
 * reach it at all (agent/appsscript.json). ANYONE means "any signed-in
 * Google account", not anonymous — but it does mean the domain restriction
 * is no longer what keeps strangers out. This list is. Every entry is one
 * account that can be asked to lend its name, so keep it to accounts you
 * personally control, and empty it when the test is done:
 *
 *   1. clear this array
 *   2. set agent/appsscript.json webapp.access back to "DOMAIN"
 *   3. push + redeploy the agent
 *
 * Nothing else in the tool depends on it being populated.
 */
// Cleared: the approval flow is proven, so the test access is closed. A test pins this empty (test/qa.mjs).
const EXTERNAL_TEST_DELEGATORS = [];

/** The one place "may this account take part at all" is decided. */
function isAllowedAgentUser_(email) {
  const clean = String(email || '').toLowerCase().trim();
  if (!clean) return false;
  if (clean.endsWith('@' + REPLY_TO_DOMAIN)) return true;
  return EXTERNAL_TEST_DELEGATORS.indexOf(clean) !== -1;
}

// Defence in depth alongside the appsscript.json domain restriction (see
// docs/ARCHITECTURE.md §2) — the 2-3 admins who may build/launch campaigns.
const ADMIN_ALLOWLIST = [
  'vyom.chopra@moveinsync.com',
];

// The gateway web app's /exec URL — NOT admin's. Agents call gateway/, never
// admin/, directly (see docs/ARCHITECTURE.md §2 "Agent-API Gateway" for why
// they're separate projects). Never changes without a redeploy of the
// EXISTING deployment (README hard rule 7), which keeps this constant stable.
const CENTRAL_WEBAPP_URL = 'https://script.google.com/macros/s/AKfycbyLM5Wyr9S_isiYbk1MPMKT3XMzjgg9r6pXBXKIQhbz7xlnScOVZwnaK14jX9DZTunA/exec';

/**
 * The agent web app — ONE deployment, shared by everyone.
 *
 * It is deployed executeAs USER_ACCESSING + access DOMAIN, so each visitor
 * runs as themselves with their own OAuth grant, their own trigger, and their
 * own UserProperties. That is what makes delegation possible at all: a CTO
 * lends their name by opening this URL, not by being given a copy of the
 * project. (It used to be one project per exec, which is why this comment
 * previously said the opposite — that design is what forced an admin to type
 * other people's permissions in on their behalf.)
 *
 * admin/Delegation.gs appends ?approve=<token> to this to build the single
 * link a delegator receives.
 */
const AGENT_WEBAPP_URL = 'https://script.google.com/macros/s/AKfycbxP0ae8lcMhVYJg4dp5VeSYZAr7_benBZ3zF4CTTFGTyZAA2RhkwD9u-9epCZpGmqkt/exec';

/**
 * Rewrites an Apps Script /exec URL into its Workspace-scoped form:
 *
 *   https://script.google.com/macros/s/<ID>/exec
 *   https://script.google.com/a/macros/moveinsync.com/s/<ID>/exec
 *
 * Both point at the same deployment. The difference is which Google account
 * the browser tries to use, and it matters far more than it looks.
 *
 * The plain form resolves against whatever account happens to be active in
 * that browser. Plenty of people are signed into a personal gmail.com
 * account as well as their work one — and because these deployments are
 * domain-restricted, Google responds to the personal account by demanding
 * re-verification of an account that can never be authorized anyway. On a
 * managed device that re-auth can itself be blocked, so the person is left
 * on a "Verify it's you / Something went wrong" screen with no way forward
 * and no indication that the real problem is which account they're using.
 *
 * That is exactly what happened to the first delegator who tried an approval
 * link, and from their side it looked like our tool was broken. The /a/
 * form pins the account to the domain and the whole failure mode disappears,
 * so every link we hand a human goes out in this form.
 */
function domainScopedUrl_(execUrl) {
  const url = String(execUrl || '');
  if (url.indexOf('/a/macros/') !== -1) return url; // already scoped
  return url.replace('script.google.com/macros/', 'script.google.com/a/macros/' + REPLY_TO_DOMAIN + '/');
}

/** The admin console's own URL — used in operator-facing alerts so a notification links straight to the console. */
const ADMIN_WEBAPP_URL = 'https://script.google.com/macros/s/AKfycbzkVMxLpWszLRqL9ec9M3LNI0wRUtTAwadZ6eEoHxoQWuia_B6XEiObHlT5Smq3bsY/exec';

/**
 * Reoon Email Verifier (emailverifier.reoon.com) — hard checks on recipient
 * addresses before send: syntax, disposable-domain, role-account, and MX
 * existence, with an optional real-time mailbox handshake in 'power' mode.
 *
 * Empty by default and MUST STAY THAT WAY IN THIS FILE. admin/EmailVerify.gs
 * treats a blank key as "feature off" everywhere, not an error — importing
 * and launching campaigns work identically with or without it configured.
 * Put a real key in a Script Property instead (Project Settings > Script
 * Properties, key REOON_API_KEY) so it never lands in git history; this
 * constant is only the "did anyone configure it" switch. test/qa.mjs fails
 * the build if this is ever non-empty, specifically to keep it that way.
 *
 * 'quick' mode checks syntax/disposable/role/MX only — fast, no mailbox
 * contact. 'power' additionally does a real SMTP handshake to confirm the
 * mailbox exists — slower, and Reoon bills it as a higher-cost check.
 */
const REOON_API_KEY = '';
const REOON_MODE = 'quick';
/**
 * Address checking is HELD BACK (2026-12-17): every check was coming back from Reoon as HTTP 403 (key or plan), so
 * nothing was being verified and lists were being stamped `error_http_403`. While this is false the tool behaves as
 * if no checking service exists: no list is blocked for being unchecked, nothing is sent to Reoon, and a saved key
 * is left alone. Bounces are still watched after sending (the first-five soak and the per-sender bounce pause).
 * Set to true once a check on a known-good address comes back clean.
 */
const REOON_ENABLED = false;

/**
 * Open and click tracking.
 *
 * Both were deliberately absent until now, and the reasoning is still worth
 * knowing rather than just reversing: a tracking pixel is one of the clearer
 * signals that mail is bulk, and open rates are far less trustworthy than
 * they look. Apple Mail Privacy Protection pre-fetches images on the
 * recipient's behalf, so a large and unknowable share of "opens" are machines
 * that no human ever read. Gmail proxies images too. At a 20/day cap the
 * sample is small enough that this noise can swamp the signal.
 *
 * So they are recorded honestly rather than flatteringly:
 *   - an open logged within OPEN_MACHINE_WINDOW_SEC of the send is marked
 *     machine-suspected, because humans rarely open in under a few seconds
 *   - unique and total are reported separately, never merged
 *   - clicks are reported alongside, and are the number to trust: a click is
 *     a deliberate human action that no privacy proxy performs
 *
 * Turning either off is a one-word change and needs no other edits — the
 * renderer simply stops injecting, and existing data stays valid.
 */
const TRACK_OPENS = true;
/**
 * Default for NEW campaigns; each campaign can override it (Campaigns.track_clicks).
 * Off by default: every tracked link is rewritten to a redirect on
 * script.google.com, an unbranded host that does the inbox placement of cold
 * email no favours — and placement is what open rate is made of. Switch it on
 * per campaign when the clicks are worth that, or once TRACKING_PIXEL_BASE
 * below points at our own subdomain and links are no longer anonymous redirects.
 */
const TRACK_CLICKS = false;

/**
 * Where the open pixel is fetched from. Blank = the gateway's Apps Script URL,
 * which works but cannot serve an image: it returns an empty text body, so the
 * open is logged while the recipient's client holds a broken 1x1. Point this at
 * a host we control, on our own subdomain, to serve a real GIF — see
 * tracking-relay/README.md for the service that does it (in the company's internal-tools cluster, open to the internet
 * because recipients' mail apps load the image).
 * Include the path, no query string:  'https://t.example.com/o.gif'
 *
 * Takes effect for sends made after it is changed; mail already delivered keeps
 * pointing where it pointed. Set it back to '' to undo (opens then go via the Google address again).
 */
const TRACKING_PIXEL_BASE = 'https://links.moveinsync.com/o.gif';

/** Each mail gets its own pixel address and tag (pixelTag_ in Tracking.gs). false = the old fixed /o.gif?px= shape. */
const PIXEL_ROTATE = true;

function pixelBaseUrl_() {
  return TRACKING_PIXEL_BASE || CENTRAL_WEBAPP_URL;
}

/**
 * What a campaign wants tracked. A blank cell means "never set" — every
 * campaign created before these columns existed — and takes the defaults above
 * rather than silently turning tracking off.
 */
function campaignTracking_(campaign) {
  const pick = function (cell, dflt) {
    if (cell === '' || cell === undefined || cell === null) return dflt;
    return cell === true || String(cell).toLowerCase() === 'true';
  };
  // "No pixel on the first mail": a first mail (no followup_of) carries no pixel, its follow-ups do. Off by default,
  // so a campaign that is one mail and nothing more keeps counting opens.
  const firstMailPlain = !(campaign && campaign.followup_of) && pick(campaign && campaign.skip_first_pixel, false);
  return {
    opens: pick(campaign && campaign.track_opens, TRACK_OPENS) && !firstMailPlain,
    clicks: pick(campaign && campaign.track_clicks, TRACK_CLICKS),
  };
}

/** An "open" faster than this after sending is almost certainly a prefetch, not a person. */
const OPEN_MACHINE_WINDOW_SEC = 10;

const AGENT_VERSION = '0.26.0'; // bump alongside package.json's version — see docs/RELEASE_PROCESS.md

/**
 * Synthetic queue rows and the throwaway campaign status that go with them.
 * Defined here, in the one file every project bundles, because all three
 * projects read them: the gateway once referenced TEST_CAMPAIGN_STATUS while it
 * was defined only in admin/, so pendingCampaignsForSender threw a
 * ReferenceError that the agent swallowed — the per-campaign review queue
 * silently never worked. test/qa.mjs now checks each bundle for free names.
 *
 * Seed sends go to our own test mailboxes, not to prospects. They are queued
 * with a synthetic recipient id rather than a Recipients row, because there is
 * no prospect to record — which means every lookup path has to know about them
 * explicitly. (It didn't, originally: pollDueJobs looked the id up in
 * Recipients, got null, and silently dropped the job, so seed sends were
 * queued and never delivered.)
 *
 * A one-off test send (arbitrary address, arbitrary content, through the real
 * render/merge/MIME/transport path) is kept distinct from a seed on purpose,
 * because the two need DIFFERENT rules. Both skip the daily cap and the send
 * window — neither is a prospect touch. But a seed goes to SEED_MAILBOXES, a
 * fixed list of our own inboxes, so skipping the suppression check is
 * harmless; a test send goes wherever the operator types, which could be
 * someone who has unsubscribed. Test sends are suppression-checked like any
 * real send.
 */
const TEST_CAMPAIGN_STATUS = 'test';
const SEED_PREFIX = 'seed:';
const TEST_PREFIX = 'test:';

function isSeedRecipientId_(recipientId) {
  return String(recipientId || '').indexOf(SEED_PREFIX) === 0;
}

function isTestRecipientId_(recipientId) {
  return String(recipientId || '').indexOf(TEST_PREFIX) === 0;
}

/** A queue row that is a real touch on a prospect — not a seed, not a one-off test send. */
function isProspectQueueRow_(queueRow) {
  return !isSeedRecipientId_(queueRow.recipient_id) && !isTestRecipientId_(queueRow.recipient_id);
}

/** Test sends, finished campaigns and halted ones are over — nothing is left to review, approve or send. */
function isClosedCampaignStatus_(status) {
  return status === TEST_CAMPAIGN_STATUS || status === 'completed' || status === 'halted';
}

/**
 * Campaign lifecycle. Writers go through transitionCampaign_ (admin/Campaign.gs)
 * rather than assigning these strings, so a halted campaign cannot be moved
 * back to canary and a running one cannot be re-seeded.
 */
const CAMPAIGN_STATUS = {
  draft: 'draft',
  preflight_passed: 'preflight_passed',
  canary: 'canary',
  running: 'running',
  paused: 'paused',
  completed: 'completed',
  halted: 'halted',
  // The automatic flow (admin/AutoCampaign.gs). A campaign started with "Send" moves
  // through these on its own; the manual path never uses them.
  awaiting_approval: 'awaiting_approval', // waiting for every sender to agree
  seeding: 'seeding',                     // test email out from each sender
  canary_wait: 'canary_wait',             // first few sent, soaking before the rest
  releasing: 'releasing',                 // scheduling the rest (claimed, so two runs cannot both do it)
};

/**
 * Which send path the agent uses — see agent/Transport.gs.
 *   'auto'     probe the Gmail API once per run, prefer it, fall back to MailApp
 *   'advanced' force the Gmail REST path (fails if the API isn't enabled)
 *   'mailapp'  force the built-in MailApp path (needs no Google Cloud access)
 * Leave on 'auto' unless deliberately testing one path.
 */
const TRANSPORT_MODE = 'auto';

/**
 * How often each agent polls for due work. Apps Script only accepts
 * 1, 5, 10, 15 or 30.
 *
 * This is the resolution limit on send timing: a campaign asking for 5-minute
 * spacing cannot be honoured by a 5-minute poll, since a job due at 10:05 is
 * picked up somewhere in 10:05–10:10 and the real gap lands anywhere between
 * 5 and 10 minutes. 1 keeps timing accurate to about a minute, and at pilot
 * volume the cost is trivial — a tick with nothing due is one Sheet read.
 * Raise it if execution quota ever becomes the binding constraint.
 */
const AGENT_POLL_MINUTES = 1;

/**
 * Multi-touch sequences require reply detection, which requires the Gmail API
 * (docs/GCP_CONSTRAINT.md). With it unavailable, a follow-up could fire at
 * someone who already replied "please stop" — the exact incident the whole
 * Tier B argument was built to prevent. Until reply detection is confirmed
 * working, campaigns are single-touch and this stays false. Enforced in
 * admin/Preflight.gs, not merely documented here.
 */
const ALLOW_MULTI_TOUCH = false;

/**
 * Open and click tracking endpoints.
 *
 * These live in gateway/ because it is already deployed ANYONE_ANONYMOUS —
 * a tracking pixel is fetched by a stranger's mail client with no Google
 * session, so it cannot live anywhere that requires authentication.
 *
 * Design constraints that shaped this:
 *
 *   1. The URL must not leak the recipient. An address in a query string ends
 *      up in mail-client logs, proxy logs, and anyone's browser history. The
 *      token is an opaque id stored on the Queue row instead, and resolves to
 *      the recipient only on our side.
 *
 *   2. A tracking request must never be able to change anything. These
 *      handlers only append to the Tracking log. Nothing here can send,
 *      cancel, approve, or alter a campaign, no matter what is passed.
 *
 *   3. Failing to record must never break the recipient's experience. If the
 *      log write throws, the pixel still returns an image and the link still
 *      redirects. Analytics losing a row is a nuisance; a dead link in mail
 *      sent under a CTO's name is not.
 */

/**
 * What we can actually return, versus what we would like to.
 *
 * Apps Script's doGet may only return HtmlOutput or TextOutput — there is no
 * way to serve image bytes with an image/* content type. Returning a Blob
 * looks reasonable and is not: it fails after the handler has run, so the
 * open is still logged but the recipient's client receives a 5KB Apps Script
 * error page where a 1x1 image should be. Verified by fetching the live
 * endpoint, which is the only way this surfaces — nothing about the code
 * suggests it.
 *
 * So the response is an empty text body instead. The consequences, stated
 * plainly rather than discovered later:
 *
 *   - the open IS recorded; that half works exactly as intended
 *   - the img element resolves to nothing. At 1x1 with explicit dimensions
 *     this is invisible in practice, though a client that shows placeholders
 *     for broken images may render a tiny artefact
 *   - a client that retries a failed image can log a second open, which is
 *     one more reason unique-per-recipient is the figure reported and raw
 *     event counts are not
 *
 * Serving a real GIF would mean hosting it somewhere that can return binary,
 * which means an external dependency this tool deliberately does not have.
 */
function trackingPixelResponse_() {
  return ContentService.createTextOutput('').setMimeType(ContentService.MimeType.TEXT);
}

/** Resolves an opaque tracking id back to the send it belongs to. Returns null rather than throwing — a bad token is not an error worth surfacing to a mail client. */
function queueRowForTrackingId_(trackingId) {
  const clean = String(trackingId || '').trim();
  if (!clean) return null;
  const rows = readRows_('Queue', function (q) { return q.tracking_id === clean; });
  return rows.length ? rows[0] : null;
}

/**
 * An open recorded within seconds of the send is a machine prefetching the
 * image, not a person reading — Apple Mail Privacy Protection does this for
 * every message it receives, and it is the single biggest reason raw open
 * rates overstate engagement. Recorded, but flagged, so reporting can show
 * both numbers instead of silently picking one.
 */
function looksMachineOpened_(queueRow, now) {
  if (!queueRow || !queueRow.sent_at) return false;
  const gap = (now - new Date(queueRow.sent_at)) / 1000;
  return gap >= 0 && gap < OPEN_MACHINE_WINDOW_SEC;
}

function recordTrackingEvent_(kind, queueRow, url, userAgent) {
  const now = new Date();
  appendRow_('Tracking', {
    ts: now,
    kind: kind,
    campaign_id: queueRow ? queueRow.campaign_id : '',
    recipient_id: queueRow ? queueRow.recipient_id : '',
    sender_email: queueRow ? queueRow.sender_email : '',
    url: url || '',
    user_agent: String(userAgent || '').slice(0, 300),
    machine_suspected: kind === 'open' ? looksMachineOpened_(queueRow, now) : false,
  });
}

/** GET ?px=<id> — the open pixel. Always returns an image, whatever else happens. */
function handleTrackingPixel_(e) {
  try {
    const row = queueRowForTrackingId_(e.parameter.px);
    if (row) recordTrackingEvent_('open', row, '', (e.parameter.ua || ''));
  } catch (err) {
    console.error('[tracking] pixel: ' + err.message);
  }
  return trackingPixelResponse_();
}

/**
 * GET ?ln=<id>&u=<encoded target> — a tracked link.
 *
 * Only ever redirects to an http(s) target. Without that check this endpoint
 * would be an open redirect on a Google-owned domain: anyone could hand out
 * a script.google.com link that silently forwards to a site of their
 * choosing, borrowing our domain's credibility to do it. Also refuses
 * javascript: and data:, which some clients would execute.
 */
function handleTrackedLink_(e) {
  const link = resolveTrackedLink_(e);
  if (link.allowed && link.row) {
    try { recordTrackingEvent_('click', link.row, String(e.parameter.u), e.parameter.ua || ''); } catch (err) { console.error('[tracking] link: ' + err.message); }
  }
  if (!link.allowed) {
    return HtmlService.createHtmlOutput('<p>That link is not valid.</p>');
  }
  return HtmlService.createHtmlOutput(trackedLinkPage_(String(e.parameter.u)))
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/**
 * The hop page. Apps Script cannot emit a 302, and it never serves a page on its own: it runs it inside a frame on
 * script.google.com. A <meta refresh> (what this used to be) moves only that frame, and any site that refuses to be
 * framed (moveinsync.com sends X-Frame-Options SAMEORIGIN and frame-ancestors 'self') then shows "refused to connect".
 * So the page moves the whole tab (window.top), and every link on it opens in the whole tab, with a plain button as the
 * way through if a browser stops the automatic move. Nothing here may navigate the frame itself.
 */
function trackedLinkPage_(target) {
  const attr = target.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const host = hostOfUrl_(target).replace(/[^a-z0-9.\-]/g, '');
  const js = JSON.stringify(target).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, function (c) { return c === '\u2028' ? '\\u2028' : '\\u2029'; });
  return '<!doctype html><html><head><meta charset="utf-8"><base target="_top">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Opening ' + host + '</title></head>'
    + '<body style="margin:0;padding:56px 16px;text-align:center;font-family:Arial,Helvetica,sans-serif;color:#1f2937">'
    + '<p style="font-size:15px;margin:0 0 18px">Opening ' + host + '…</p>'
    + '<a href="' + attr + '" target="_top" style="display:inline-block;padding:12px 22px;border-radius:6px;'
    + 'background:#12355b;color:#ffffff;text-decoration:none;font-size:15px">Continue to ' + host + '</a>'
    + '<script>try { window.top.location.replace(' + js + '); } catch (e) {}</script>'
    + '</body></html>';
}

// A backslash is read as a slash by browsers, and a space or line break can hide a second address, so none of them may appear.
const UNSAFE_URL_CHARS_RE = /[\\\s\u0000-\u001f]/;
function isCleanWebUrl_(url) {
  return /^https?:\/\//i.test(url) && !UNSAFE_URL_CHARS_RE.test(url);
}

/**
 * Decides one tracked-link request: { allowed, row }. It forwards only a real send to an address that campaign's own email links
 * to; without both, this is an open redirect on a Google-owned domain. If the Sheet cannot be read at all we cannot check, and a
 * dead link in mail sent under a person's name is worse than the narrow risk, so only that failure lets a clean link through
 * (and records nothing).
 */
function resolveTrackedLink_(e) {
  const target = String(e.parameter.u || '');
  if (!isCleanWebUrl_(target)) return { allowed: false, row: null };
  try {
    const row = queueRowForTrackingId_(e.parameter.ln);
    return { allowed: !!row && trackedTargetBelongsTo_(row, target), row: row };
  } catch (err) {
    console.error('[tracking] link lookup: ' + err.message);
    return { allowed: true, row: null };
  }
}

/** The host of an http(s) address, lower-cased, ignoring any user:pass@ in front of it. '' if it has none. */
function hostOfUrl_(url) {
  const m = String(url).match(/^https?:\/\/(?:[^\/?#@]*@)?([^\/?#:]+)/i);
  return m ? m[1].toLowerCase() : '';
}

/**
 * Is this address one the campaign's own email links to? Compared by host, so a per-person path or query still works.
 * The target must already have passed isCleanWebUrl_, so a browser cannot read it differently from this parser.
 * A campaign whose links are themselves merge tags has no fixed hosts to compare, so only the send itself is checked.
 */
function trackedTargetBelongsTo_(queueRow, target) {
  const want = hostOfUrl_(target);
  if (!want) return false;
  const campaign = findRow_('Campaigns', queueRow.campaign_id);
  if (!campaign) return false;
  const source = String(campaign.body_source || '');
  if (/href\s*=\s*["']\s*\{\{/i.test(source)) return true;
  const re = /https?:\/\/(?:[^\/?#@"'\s<>]*@)?([^\/?#:"'\s<>]+)/gi;
  let m;
  while ((m = re.exec(source))) { if (m[1].toLowerCase() === want) return true; }
  return false;
}

/** True when a doGet is a tracking request rather than someone opening the endpoint in a browser. */
function isTrackingRequest_(e) {
  const p = (e && e.parameter) || {};
  return !!(p.px || p.ln);
}

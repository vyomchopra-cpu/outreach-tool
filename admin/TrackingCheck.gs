/**
 * Reachability check for the open pixel. Kept out of Health.gs on purpose:
 * the health snapshot is pinned (test/qa.mjs) to carry no open/click metrics.
 */
/**
 * Does the open pixel answer at all, and from where? Fetches the same URL a
 * recipient's mail client would, using a well-formed id that matches no send,
 * so the check records nothing.
 *
 * Reports whether it serves a real image: the gateway's Apps Script pixel
 * cannot (empty text), a tracking host can. The result is reachability, not
 * proof an open will register — that needs a real send and a real open.
 */
function trackingSelfTest() {
  requireAdmin_();
  const base = pixelBaseUrl_();
  const url = base + '?px=' + new Array(33).join('0');
  const started = Date.now();
  try {
    const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
    const headers = res.getHeaders();
    const contentType = String(headers['Content-Type'] || headers['content-type'] || '');
    return {
      ok: res.getResponseCode() === 200,
      host: base.replace(/^https?:\/\//, '').split('/')[0],
      customHost: !!TRACKING_PIXEL_BASE,
      httpCode: res.getResponseCode(),
      ms: Date.now() - started,
      contentType: contentType,
      servesImage: /^image\//i.test(contentType),
    };
  } catch (e) {
    return { ok: false, host: base, customHost: !!TRACKING_PIXEL_BASE, error: String(e.message || e) };
  }
}

/**
 * Run by the 15-minute health check (runHealthCheck_). Records whether the pixel host serves images — the old address
 * and one of the rotated ones — and, once every PIXEL_GUARD.blocklistCheckHours, whether the domain in the pixel address
 * is on Spamhaus's domain blocklist. The gateway reads both when it hands out mail (pixelGuard_).
 * Only for our own pixel host: with no TRACKING_PIXEL_BASE the pixel is the gateway itself and nothing is recorded.
 * Returns the issues to raise (same shape as desiredIssues_).
 */
function runPixelChecks_(now) {
  if (!TRACKING_PIXEL_BASE) return [];
  const issues = [];
  const zero = new Array(33).join('0');
  const urls = [TRACKING_PIXEL_BASE + '?px=' + zero];
  if (PIXEL_ROTATE) urls.push(pixelSrc_(TRACKING_PIXEL_BASE, zero));
  const failures = [];
  urls.forEach(function (url) {
    try {
      const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
      const h = res.getHeaders();
      const type = String(h['Content-Type'] || h['content-type'] || '');
      if (res.getResponseCode() !== 200 || !/^image\//i.test(type)) failures.push(url.replace(zero, '<id>') + ' answered ' + res.getResponseCode() + ' ' + type);
    } catch (e) {
      failures.push(url.replace(zero, '<id>') + ': ' + String(e && e.message || e));
    }
  });
  setPixelHealth_(!failures.length, failures.join('; '));
  if (failures.length) {
    issues.push({ kind: 'pixel_down', key: 'pixel_down', severity: 'critical', people: 1,
      summary: 'The open pixel is not answering — mail is going out without it',
      detail: failures.join('; ') + '. Mail keeps sending, just without the pixel, until the host answers again. Check '
        + 'the pixel service (tracking-relay/README.md).' });
  }

  const last = pixelBlocklistRecord_();
  if (!last.atMs || (now.getTime() - last.atMs) >= PIXEL_GUARD.blocklistCheckHours * 3600000) {
    setPixelBlocklist_(checkPixelDomainBlocklist_());
  }
  const listed = pixelBlocklistRecord_().listedOn;
  if (listed) {
    issues.push({ kind: 'pixel_blocklisted', key: 'pixel_blocklisted', severity: 'critical', people: 1,
      summary: 'The tracking domain is on a blocklist — tracking is off for all mail',
      detail: registeredDomain_(TRACKING_PIXEL_BASE.replace(/^https?:\/\//, '').split('/')[0]) + ' is listed on ' + listed
        + '. Every send now goes without the pixel and without tracked links. Ask DevOps/IT to request delisting; the '
        + 'next daily check turns tracking back on by itself once it is clear.' });
  }
  return issues;
}

/**
 * Spamhaus DBL, through Spamhaus's own Data Query Service with the free key in Script Property SPAMHAUS_DQS_KEY
 * (spamhaus.com → Data Query Service, free for low volume). Public DNS resolvers — the only kind Apps Script can reach,
 * over DNS-over-HTTPS — get "refused" from every major list, which says nothing about the domain, so without the key the
 * check is recorded as not set up instead of guessing.
 * @return '' (clean) | 'listed: Spamhaus DBL' | 'unchecked: <why>'
 */
function checkPixelDomainBlocklist_() {
  const key = PropertiesService.getScriptProperties().getProperty('SPAMHAUS_DQS_KEY');
  if (!key) return 'unchecked: no SPAMHAUS_DQS_KEY';
  const domain = registeredDomain_(TRACKING_PIXEL_BASE.replace(/^https?:\/\//, '').split('/')[0]);
  const name = domain + '.' + key + '.dbl.dq.spamhaus.net';
  try {
    const res = UrlFetchApp.fetch('https://dns.google/resolve?type=A&name=' + encodeURIComponent(name), { muteHttpExceptions: true });
    const verdict = dblVerdict_(JSON.parse(res.getContentText()));
    if (verdict === 'listed') return 'listed: Spamhaus DBL';
    if (verdict === 'clean') return '';
    return 'unchecked: Spamhaus did not give an answer';
  } catch (e) {
    return 'unchecked: ' + String(e && e.message || e);
  }
}

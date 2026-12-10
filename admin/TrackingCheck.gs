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

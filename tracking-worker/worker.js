/**
 * Open-tracking pixel host — a real 1x1 GIF on a domain we control.
 *
 * Why this exists: the gateway (Apps Script) can log an open but cannot serve
 * an image, so today's pixel resolves to an empty text response on
 * script.google.com. This answers every request instantly with a genuine
 * image/gif and passes the open on to the gateway in the background, so the
 * recipient's mail client never waits on Apps Script and never sees an error.
 *
 * What it deliberately does NOT do:
 *   - It holds no secrets and reads no data. The only thing it learns is an
 *     opaque id minted by the gateway (32 hex characters); the id resolves to a
 *     recipient only inside the gateway's Sheet.
 *   - It never fails the image. If the gateway is slow or down, the GIF is
 *     still returned and the open is simply not recorded.
 *   - It forwards only well-formed ids, so junk traffic is never relayed.
 *
 * Runs unchanged on Cloudflare Workers; the fetch handler is plain Web
 * standard, so a Deno Deploy / Vercel Edge port is a few lines.
 */

// 1x1 transparent GIF.
const GIF = Uint8Array.from(
  atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'),
  (c) => c.charCodeAt(0),
);

// Matches newTrackingId_() in shared/Tracking.gs: two UUIDs, dashes removed, first 32 chars.
const ID_PATTERN = /^[0-9a-f]{32}$/;

export default {
  async fetch(request, env, ctx) {
    const id = new URL(request.url).searchParams.get('px') || '';

    if (ID_PATTERN.test(id) && env.GATEWAY_URL) {
      // waitUntil: the image goes out now, the forward continues afterwards.
      ctx.waitUntil(forwardOpen(env.GATEWAY_URL, id));
    }

    return new Response(request.method === 'HEAD' ? null : GIF, {
      status: 200,
      headers: {
        'content-type': 'image/gif',
        'content-length': String(GIF.length),
        // Ask clients and proxies to fetch again next time, so a second open
        // can register. (Gmail's image proxy otherwise serves a cached copy.)
        'cache-control': 'no-store, no-cache, must-revalidate, max-age=0',
        pragma: 'no-cache',
        'x-robots-tag': 'noindex',
      },
    });
  },
};

/** Apps Script answers a GET with a redirect hop that intermittently fails, so retry a couple of times. */
async function forwardOpen(gatewayUrl, id) {
  const target = gatewayUrl + (gatewayUrl.includes('?') ? '&' : '?') + 'px=' + encodeURIComponent(id);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(target, { redirect: 'follow' });
      if (res.ok) return;
    } catch (e) {
      // try again; losing one open is acceptable, breaking the image is not
    }
  }
}

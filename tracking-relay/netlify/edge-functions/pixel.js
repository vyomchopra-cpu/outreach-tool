/**
 * Open-tracking pixel relay (Netlify Edge Function) — a real 1x1 GIF on a hostname we control.
 *
 * Built for a host that only needs a CNAME from outside DNS (links.moveinsync.com — the company DNS is on Route 53).
 * It answers every request instantly with a genuine image/gif and passes the open to our gateway in the background, so
 * a mail client never waits on Apps Script and never sees an error. It holds no secrets and reads no data: the only
 * thing it learns is an opaque 32-character id that means something only inside the gateway's Sheet. It forwards
 * only well-formed ids, so junk traffic is never relayed.
 */
const GATEWAY_URL = 'https://script.google.com/macros/s/AKfycbyLM5Wyr9S_isiYbk1MPMKT3XMzjgg9r6pXBXKIQhbz7xlnScOVZwnaK14jX9DZTunA/exec';

// 1x1 transparent GIF.
const GIF = Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'), (c) => c.charCodeAt(0));

// Matches newTrackingId_() in shared/Tracking.gs: two UUIDs, dashes removed, first 32 chars.
const ID_PATTERN = /^[0-9a-f]{32}$/;

export default async (request, context) => {
  const id = new URL(request.url).searchParams.get('px') || '';
  const gateway = (typeof Netlify !== 'undefined' && Netlify.env.get('GATEWAY_URL')) || GATEWAY_URL;

  if (ID_PATTERN.test(id)) {
    // waitUntil: the image goes out now, the forward carries on afterwards.
    context.waitUntil(forwardOpen(gateway, id));
  }

  return new Response(request.method === 'HEAD' ? null : GIF, {
    status: 200,
    headers: {
      'content-type': 'image/gif',
      'content-length': String(GIF.length),
      // Ask clients and proxies to fetch again next time, so a second open can register.
      'cache-control': 'no-store, no-cache, must-revalidate, max-age=0',
      pragma: 'no-cache',
      'x-robots-tag': 'noindex',
    },
  });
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

export const config = { path: '/o.gif' };

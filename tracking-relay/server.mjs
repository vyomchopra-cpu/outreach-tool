/**
 * Open-tracking pixel relay — a real 1x1 GIF on a hostname we control, as a small container.
 *
 * GET /o.gif?px=<32 hex>   always answers 200 image/gif at once; a well-formed id is passed to the gateway afterwards
 * GET /healthz             200 "ok" (for the platform's liveness / readiness / startup probes; / answers too)
 * (any of these also works under a context path the ingress adds, e.g. /pixel/o.gif)
 * anything else            404
 *
 * It holds no secrets and reads no data: the only thing it learns is an opaque id that means something only inside the
 * gateway's Sheet. It never fails the image — if the gateway is slow or down the GIF still goes out and the open is
 * simply not recorded. It forwards only well-formed ids, retries a flaky gateway a couple of times, caps how many
 * forwards are in flight at once (so a flood of made-up ids cannot be turned into a flood at the gateway), and drops
 * an identical id seen again within a few seconds.
 *
 * Configuration (environment): PORT (default 3000), GATEWAY_URL (default: the live gateway).
 * No dependencies — Node's own http and fetch only.
 */
import http from 'node:http';

export const DEFAULT_GATEWAY_URL = 'https://script.google.com/macros/s/AKfycbyLM5Wyr9S_isiYbk1MPMKT3XMzjgg9r6pXBXKIQhbz7xlnScOVZwnaK14jX9DZTunA/exec';
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
// Matches newTrackingId_() in shared/Tracking.gs: two UUIDs, dashes removed, first 32 chars.
const ID_PATTERN = /^[0-9a-f]{32}$/;
const MAX_IN_FLIGHT = 25;
const DUPLICATE_WINDOW_MS = 5000;
const FORWARD_TIMEOUT_MS = 8000;

export function createRelay({ gatewayUrl = DEFAULT_GATEWAY_URL, fetchImpl = fetch, log = () => {} } = {}) {
  let inFlight = 0;
  const recent = new Map(); // id -> time last relayed

  async function forwardOpen(id) {
    const target = gatewayUrl + (gatewayUrl.includes('?') ? '&' : '?') + 'px=' + encodeURIComponent(id);
    inFlight++;
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await fetchImpl(target, { redirect: 'follow', signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS) });
          if (res.ok) return;
        } catch (e) {
          // try again; losing one open is acceptable, breaking the image is not
        }
      }
      log('gateway did not accept an open after 3 tries');
    } finally {
      inFlight--;
    }
  }

  function shouldRelay(id) {
    if (!ID_PATTERN.test(id)) return false;
    const now = Date.now();
    if (recent.size > 5000) { for (const [k, t] of recent) if (now - t > DUPLICATE_WINDOW_MS) recent.delete(k); }
    if (recent.has(id) && now - recent.get(id) < DUPLICATE_WINDOW_MS) return false;
    if (inFlight >= MAX_IN_FLIGHT) return false;
    recent.set(id, now);
    return true;
  }

  const server = http.createServer((req, res) => {
    // A request line like "GET //" makes new URL() throw. Uncaught, that ends the whole process — one stranger's request
    // would stop every open from being counted — so a bad address is answered, not thrown.
    let url;
    try { url = new URL(req.url, 'http://relay'); } catch (e) {
      res.writeHead(400, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
      return res.end('bad request');
    }
    // The platform routes a context path to the service (for example /pixel) and may or may not strip it before the
    // request arrives, so the routes match by their ending: /o.gif, /pixel/o.gif, /healthz, /pixel/healthz all work.
    const path = url.pathname.replace(/\/+$/, '');
    if (path === '' || path.endsWith('/healthz')) { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
    if (path.endsWith('/o.gif') && (req.method === 'GET' || req.method === 'HEAD')) {
      const id = url.searchParams.get('px') || '';
      if (shouldRelay(id)) forwardOpen(id); // not awaited: the image goes out now
      res.writeHead(200, {
        'content-type': 'image/gif',
        'content-length': GIF.length,
        // Ask clients and proxies to fetch again next time, so a second open can register.
        'cache-control': 'no-store, no-cache, must-revalidate, max-age=0',
        pragma: 'no-cache',
        'x-robots-tag': 'noindex',
      });
      return res.end(req.method === 'HEAD' ? undefined : GIF);
    }
    res.writeHead(404, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
    res.end('not found');
  });
  server.keepAliveTimeout = 65000; // longer than a typical load balancer's idle timeout
  return server;
}

// Listen unless a test is importing this file (it sets RELAY_NO_LISTEN). Deliberately NOT "was this file launched
// directly?": process managers load the app from their own wrapper — the platform's Node image runs it under PM2 — so
// that check is false there, the process shows as online, and nothing ever listens.
if (!process.env.RELAY_NO_LISTEN) {
  const port = Number(process.env.PORT || 3000); // 3000 is the platform's default container port for a Node service
  const server = createRelay({ gatewayUrl: process.env.GATEWAY_URL || DEFAULT_GATEWAY_URL, log: (m) => console.log(m) });
  server.listen(port, () => console.log('pixel relay listening on ' + port));
  // On a stop signal: refuse new connections, drop idle keep-alives so the platform's rollout is not held up, and exit.
  const stop = () => { server.close(() => process.exit(0)); server.closeIdleConnections(); setTimeout(() => process.exit(0), 10000).unref(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

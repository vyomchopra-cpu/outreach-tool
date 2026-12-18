/**
 * Open-tracking pixel relay — a real 1x1 GIF on a hostname we control, as a small container.
 *
 * GET /o.gif?px=<32 hex>   always answers 200 image/gif at once; a well-formed id is passed to the gateway afterwards
 * GET /<x>/<id>.gif|.png, /<x>/<id>/<name>.gif|.png   the rotated shapes the tool now writes; same behaviour, and the
 *                          answer's type follows the extension. Each answer is one of 18 transparent images per type.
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
import zlib from 'node:zlib';

export const DEFAULT_GATEWAY_URL = 'https://script.google.com/macros/s/AKfycbyLM5Wyr9S_isiYbk1MPMKT3XMzjgg9r6pXBXKIQhbz7xlnScOVZwnaK14jX9DZTunA/exec';
// Matches newTrackingId_() in shared/Tracking.gs: two UUIDs, dashes removed, first 32 chars.
const ID_PATTERN = /^[0-9a-f]{32}$/;
// Rotated addresses (see pixelTag_ in shared/Tracking.gs) carry the id in the path:
//   /<letter>/<id>.gif   /<letter>/<id>.png   /<letter>/<id>/<name>.gif   /<letter>/<id>/<name>.png
// Matched by the ending, like every route here, so a context path in front still works.
export const PATH_ID = /\/([0-9a-f]{32})(?:\/[a-z0-9-]{1,24})?\.(gif|png)$/;

// ---- Rotating images: every answer is a transparent image, but not always the same bytes. ----
// 1x1, 1x2 and 2x1, GIF and PNG, a handful of (invisible) colours: 18 of each type.
const SIZES = [[1, 1], [1, 2], [2, 1]];
const COLOURS = [[0, 0, 0], [255, 255, 255], [254, 254, 254], [240, 240, 240], [255, 250, 245], [200, 200, 200]];

function u16le(n) { return Buffer.from([n & 255, (n >> 8) & 255]); }

/** A transparent GIF89a, w*h of 1 or 2 pixels, colour index 0 transparent. */
export function makeGif(w, h, rgb) {
  // LZW (min code size 2, 3-bit codes): clear(4), one 0 per pixel, end(5), packed least-significant bit first.
  const lzw = w * h === 1 ? [0x44, 0x01] : [0x04, 0x0a];
  return Buffer.concat([
    Buffer.from('GIF89a', 'ascii'), u16le(w), u16le(h), Buffer.from([0x80, 0, 0]),
    Buffer.from([rgb[0], rgb[1], rgb[2], 255, 255, 255]),            // 2-colour global table
    Buffer.from([0x21, 0xf9, 0x04, 0x01, 0, 0, 0, 0]),               // graphic control: index 0 is transparent
    Buffer.from([0x2c, 0, 0, 0, 0]), u16le(w), u16le(h), Buffer.from([0]),
    Buffer.from([0x02, lzw.length, ...lzw, 0x00, 0x3b]),
  ]);
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** A fully transparent RGBA PNG of w x h. */
export function makePng(w, h, rgb) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const rows = [];
  for (let y = 0; y < h; y++) {
    rows.push(0); // filter: none
    for (let x = 0; x < w; x++) rows.push(rgb[0], rgb[1], rgb[2], 0);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(Buffer.from(rows))), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export const IMAGES = {
  gif: SIZES.flatMap(([w, h]) => COLOURS.map((c) => makeGif(w, h, c))),
  png: SIZES.flatMap(([w, h]) => COLOURS.map((c) => makePng(w, h, c))),
};
function pickImage(type) { const pool = IMAGES[type]; return pool[Math.floor(Math.random() * pool.length)]; }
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
    const legacy = path.endsWith('/o.gif');
    const rotated = legacy ? null : PATH_ID.exec(path);
    if ((legacy || rotated) && (req.method === 'GET' || req.method === 'HEAD')) {
      const id = legacy ? (url.searchParams.get('px') || '') : rotated[1];
      const type = legacy ? 'gif' : rotated[2];
      if (shouldRelay(id)) forwardOpen(id); // not awaited: the image goes out now
      const image = pickImage(type);
      res.writeHead(200, {
        'content-type': 'image/' + type,
        'content-length': image.length,
        // Ask clients and proxies to fetch again next time, so a second open can register.
        'cache-control': 'no-store, no-cache, must-revalidate, max-age=0',
        pragma: 'no-cache',
        'x-robots-tag': 'noindex',
      });
      return res.end(req.method === 'HEAD' ? undefined : image);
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

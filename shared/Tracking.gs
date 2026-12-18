/**
 * Injects the open pixel and rewrites links, at send time.
 *
 * Shared rather than agent-only because the admin console's preview must show
 * exactly what will be sent — a preview that quietly omits the tracking
 * rewrite would be a preview of a different email, and link rewriting is
 * precisely the sort of thing that breaks a layout or a URL without anyone
 * noticing until it has gone to real prospects.
 *
 * Applied last, after merge and rendering, so it operates on the final HTML
 * and can never have its own markup mangled by a merge tag.
 */

/** Opaque per-send id. Unguessable so tracking URLs cannot be enumerated to discover who was mailed. */
function newTrackingId_() {
  return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').slice(0, 32);
}

function trackingPixelUrl_(baseUrl, trackingId) {
  return baseUrl + '?px=' + encodeURIComponent(trackingId);
}

/**
 * Rotation. A pixel that looks the same in every mail (same path, same query name, same tag) is easy for a filter
 * rule to spot, so each mail gets its own: the path shape, the file type, the size and the tag's style and attribute
 * order all vary. The choice is read from the tracking id itself (random per send), so the console's preview shows
 * exactly what that send carries, and nothing here mentions who the mail is for.
 *
 * Only for our own relay (a TRACKING_PIXEL_BASE ending in /o.gif): it accepts every shape below (PATH_ID in
 * tracking-relay/server.mjs) and still answers the old /o.gif?px= one, so mail already sent keeps counting. The
 * gateway fallback reads only ?px=, so it keeps the old shape. PIXEL_ROTATE = false turns rotation off.
 */
const PIXEL_DIRS_ = ['i', 'a', 's', 'm', 'c', 'e', 'u', 'r'];
const PIXEL_NAMES_ = ['logo', 'spacer', 'b', 'dot', 'footer', 'line', 'brand', 'pad'];
const PIXEL_SIZES_ = [[1, 1], [1, 1], [1, 1], [2, 1], [1, 2]];
const PIXEL_STYLES_ = [
  'display:block;width:{w}px;height:{h}px;border:0',
  'border:0;outline:none;text-decoration:none',
  'display:block;border:0;height:{h}px;width:{w}px',
  'border:0;display:inline-block',
  'width:{w}px;height:{h}px;border:none;margin:0;padding:0',
  'max-width:{w}px;max-height:{h}px;border:0',
];

/** A number from part of the id, so each choice uses different hex digits. */
function pixelPick_(trackingId, from, count) {
  return parseInt(String(trackingId).slice(from, from + 3), 16) % count;
}

/** The pixel's address for this send: rotated on our relay, the old ?px= shape anywhere else. */
function pixelSrc_(pixelBase, trackingId) {
  const rotate = (typeof PIXEL_ROTATE === 'undefined' || PIXEL_ROTATE) && /\/o\.gif$/.test(pixelBase)
    && /^[0-9a-f]{32}$/.test(String(trackingId));
  if (!rotate) return trackingPixelUrl_(pixelBase, trackingId);
  const root = pixelBase.replace(/\/o\.gif$/, '');
  const dir = PIXEL_DIRS_[pixelPick_(trackingId, 0, PIXEL_DIRS_.length)];
  const ext = pixelPick_(trackingId, 3, 2) ? 'png' : 'gif';
  const named = pixelPick_(trackingId, 6, 2) === 1;
  const name = PIXEL_NAMES_[pixelPick_(trackingId, 9, PIXEL_NAMES_.length)];
  return root + '/' + dir + '/' + trackingId + (named ? '/' + name : '') + '.' + ext;
}

/** The whole <img> tag for this send. */
function pixelTag_(pixelBase, trackingId) {
  const src = pixelSrc_(pixelBase, trackingId);
  if (src.indexOf('?px=') !== -1) {
    return '<img src="' + src + '" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0" />';
  }
  const size = PIXEL_SIZES_[pixelPick_(trackingId, 12, PIXEL_SIZES_.length)];
  const style = PIXEL_STYLES_[pixelPick_(trackingId, 15, PIXEL_STYLES_.length)]
    .replace(/\{w\}/g, size[0]).replace(/\{h\}/g, size[1]);
  const attrs = [
    'src="' + src + '"', 'width="' + size[0] + '"', 'height="' + size[1] + '"', 'alt=""', 'style="' + style + '"',
  ];
  // Keep src first (some clients look for it early); shuffle the rest by the id.
  const rest = attrs.slice(1);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = pixelPick_(trackingId, 18 + i * 3, i + 1);
    const t = rest[i]; rest[i] = rest[j]; rest[j] = t;
  }
  const close = pixelPick_(trackingId, 29, 2) ? ' />' : '>';
  return '<img ' + [attrs[0]].concat(rest).join(' ') + close;
}

function trackedLinkUrl_(baseUrl, trackingId, target) {
  return baseUrl + '?ln=' + encodeURIComponent(trackingId) + '&u=' + encodeURIComponent(target);
}

/**
 * Links deliberately left alone:
 *
 *   mailto:/tel:      not web links; rewriting them breaks the client handler
 *   unsubscribe       must work even if tracking is down or the gateway is
 *                     unreachable. An opt-out that fails is a compliance
 *                     problem, and routing it through our own infrastructure
 *                     to count a click is not worth that risk.
 *   already-tracked   re-wrapping produces a redirect to a redirect
 *   anchors           #fragments go nowhere external
 */
function shouldTrackLink_(href) {
  const h = String(href || '').trim();
  if (!/^https?:\/\//i.test(h)) return false;      // covers mailto:, tel:, #, relative
  if (/[?&](px|ln)=/.test(h)) return false;         // already a tracking URL
  if (/unsub/i.test(h)) return false;               // opt-out must never depend on us
  return true;
}

/**
 * Rewrites every eligible href and appends the pixel.
 *
 * Returns the html unchanged when tracking is off or no id was supplied, so
 * callers never need to branch — and so turning tracking off is genuinely a
 * config change rather than a code path with its own behaviour.
 */
function applyTracking_(html, trackingId, baseUrl, options) {
  const o = options || {};
  const trackOpens = o.trackOpens !== undefined ? o.trackOpens : TRACK_OPENS;
  const trackClicks = o.trackClicks !== undefined ? o.trackClicks : TRACK_CLICKS;
  // The pixel may be served from a different host than the click redirects
  // (a Worker on our own subdomain vs the gateway).
  const pixelBase = o.pixelBaseUrl || baseUrl;
  if (!trackingId || !baseUrl) return html;

  let out = String(html);

  if (trackClicks) {
    out = out.replace(/(<a\b[^>]*\bhref\s*=\s*)("([^"]*)"|'([^']*)')/gi,
      function (match, prefix, quoted, dq, sq) {
        const href = dq !== undefined ? dq : sq;
        if (!shouldTrackLink_(href)) return match;
        return prefix + '"' + trackedLinkUrl_(baseUrl, trackingId, href) + '"';
      });
  }

  if (trackOpens) {
    // Last thing before </body> where there is one, otherwise appended. Some
    // clients drop trailing content after </body>, so placing it inside
    // matters more than it looks.
    const img = pixelTag_(pixelBase, trackingId);
    out = /<\/body>/i.test(out) ? out.replace(/<\/body>/i, img + '</body>') : out + img;
  }

  return out;
}

/**
 * When a send goes out without the open pixel (and, for the worst cases, without tracked links), so tracking never
 * costs inbox placement. Pure functions only: the gateway gathers the facts at hand-out (pixelGuard_ in
 * gateway/AgentApi.gs) and the admin's 15-minute health check records the pixel host's health and the blocklist result
 * (admin/TrackingCheck.gs). Thresholds are PIXEL_GUARD in Config.gs.
 *
 *   rule                                   pixel   tracked links
 *   domain in the pixel address listed     off     off     (the same domain would be in every link too)
 *   pixel host failing its check           off     on      (links go through the gateway, not the pixel host)
 *   sender bouncing above the guard rate   off     off     (protect what is left of that sender's reputation)
 *   sender in its first warm-up days       off     off     (a new sender's first mail should be plain)
 */

/**
 * @param o {now: Date, rampStartDate, bounce: {sent, bounced, rate}|null, health: {ok, atMs}|null, blocklisted: string}
 * @return {pixel: boolean, links: boolean, reasons: string[]}  pixel/links = allowed
 */
function pixelGuardDecision_(o) {
  const out = { pixel: true, links: true, reasons: [] };
  const now = o.now instanceof Date ? o.now : new Date(o.now || Date.now());
  if (o.blocklisted) {
    out.pixel = false; out.links = false; out.reasons.push('tracking domain listed on ' + o.blocklisted);
  }
  const h = o.health;
  if (h && h.ok === false && h.atMs && (now.getTime() - h.atMs) <= PIXEL_GUARD.healthMaxAgeMinutes * 60000) {
    out.pixel = false; out.reasons.push('pixel host failing its health check');
  }
  const b = o.bounce;
  if (b && b.bounced >= GOVERNANCE.bounceMinCount && b.sent >= GOVERNANCE.bounceMinSends && b.rate > PIXEL_GUARD.bounceRatePct) {
    out.pixel = false; out.links = false;
    out.reasons.push('sender bounce rate ' + Number(b.rate).toFixed(1) + '% (guard ' + PIXEL_GUARD.bounceRatePct + '%)');
  }
  if (PIXEL_GUARD.warmupDays > 0 && o.rampStartDate) {
    const start = new Date(o.rampStartDate).getTime();
    if (!isNaN(start) && (now.getTime() - start) < PIXEL_GUARD.warmupDays * 864e5) {
      out.pixel = false; out.links = false; out.reasons.push('sender warming up (first ' + PIXEL_GUARD.warmupDays + ' days)');
    }
  }
  return out;
}

/**
 * The campaign row an agent is handed, with tracking narrowed by the guard. Agents of every version read
 * campaignTracking_(job.campaign), so narrowing the row is what makes an older agent obey too.
 */
function guardedCampaign_(campaign, decision) {
  const want = campaignTracking_(campaign);
  return Object.assign({}, campaign, {
    track_opens: want.opens && decision.pixel,
    track_clicks: want.clicks && decision.links,
    skip_first_pixel: false, // already applied above; an old agent must not apply it a second time
  });
}

/** 'links.moveinsync.com' -> 'moveinsync.com'. Blocklists list the registered domain. Good for .com/.in/.io style names. */
function registeredDomain_(host) {
  const parts = String(host || '').toLowerCase().replace(/\.$/, '').split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const twoLevel = /^(co|com|net|org|gov|ac|edu)$/.test(parts[parts.length - 2]) && parts[parts.length - 1].length === 2;
  return parts.slice(twoLevel ? -3 : -2).join('.');
}

/**
 * Reads one Spamhaus DBL answer (DNS-over-HTTPS JSON). 'listed' only for a real listing code; the 127.255.255.x
 * codes are Spamhaus refusing or failing the query, which says nothing about the domain.
 * @return 'listed' | 'clean' | 'unknown'
 */
function dblVerdict_(doh) {
  if (!doh || typeof doh.Status !== 'number') return 'unknown';
  if (doh.Status === 3) return 'clean'; // NXDOMAIN: not listed
  if (doh.Status !== 0) return 'unknown';
  const ips = (doh.Answer || []).filter(function (a) { return a.type === 1; }).map(function (a) { return String(a.data); });
  if (!ips.length) return 'clean';
  if (ips.some(function (ip) { return /^127\.0\.1\.\d+$/.test(ip); })) return 'listed';
  return 'unknown';
}

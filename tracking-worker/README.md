# Tracking pixel host

Serves the open-tracking pixel from a domain **we** control, as a real GIF.
Optional: the tool works without it (the pixel then comes from the gateway on
`script.google.com`). Turn this on when open data matters.

## What it fixes

| | Gateway pixel (today) | This host |
|---|---|---|
| Response | empty text — the image is "broken", invisible at 1×1 | a real `image/gif` |
| Host in the email | `script.google.com`, anonymous | our own subdomain |
| Latency | Apps Script cold start plus a redirect hop that sometimes fails (lost opens) | instant; the open is forwarded afterwards, with retries |
| Repeat opens | Gmail's image proxy may serve a cached copy | `Cache-Control: no-store`, so a second open can register |

It cannot fix Apple Mail Privacy Protection or Gmail's own prefetching: those
fetch the pixel without a person reading. Results already shows "likely human
opens" separately for that reason. A click is the only fully reliable signal.

## What you need (two decisions, one thing only IT can do)

1. **A hostname for tracking.** Two ways to get one onto Cloudflare:
   - **A dedicated domain** (recommended): register a small domain just for
     tracking and put it on Cloudflare's free plan. No change to
     `moveinsync.com` DNS at all, and if the tracking domain is ever flagged it
     cannot damage the corporate domain's reputation.
   - **A subdomain of `moveinsync.com`**: shares the corporate domain's
     reputation (good while it is clean, bad if it is not). Cloudflare's free
     plan needs the whole zone, so this normally means asking IT to host the
     Worker (or an equivalent) and add a `CNAME`.
2. **A Cloudflare account** to run the Worker (free tier is plenty).

## Deploy

1. Put your hostname in `wrangler.toml` (`routes`) and confirm `GATEWAY_URL`.
2. From this folder: `npx wrangler login`, then `npx wrangler deploy`.
3. **Check it before using it.** Both of these must succeed:

   ```bash
   curl -sI "https://YOUR-HOST/o.gif?px=00000000000000000000000000000000"
   ```

   Expect `200` and `content-type: image/gif`.

4. In `shared/Config.gs` set
   `const TRACKING_PIXEL_BASE = 'https://YOUR-HOST/o.gif';`, then run
   `scripts/sync-shared.sh` and redeploy the **agent** (it builds the email).
   Only mail sent after that points at the new host; nothing already delivered changes.

## Rolling back

Set `TRACKING_PIXEL_BASE` back to `''` and redeploy the agent. Mail already sent
keeps pointing at the Worker, so leave it running as long as those emails can
still be opened.

## Click tracking

Not served from here. Links, when a campaign turns click tracking on, still use
the gateway redirect. Branded redirects need signed links so the host cannot be
used as an open redirect; that is a follow-up, not part of this change.

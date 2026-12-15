# Tracking pixel relay (container)

A tiny service that serves `/o.gif?px=<id>` as a real 1x1 GIF and passes the open to the tool's gateway. It exists
because the gateway (Google Apps Script) cannot serve an image or sit on a company hostname.

## What it does
| Request | Answer |
|---|---|
| `GET` / `HEAD /o.gif?px=<32 hex>` | `200 image/gif`, never cached. A well-formed id is then passed to the gateway in the background |
| `GET /healthz` | `200 ok` — liveness and readiness probe |
| anything else | `404` |

Safeguards (all covered by `test/qa.mjs`): it never fails the image even if the gateway is down; it relays only
well-formed ids; it caps forwards in flight at 25 and ignores the same id seen again within 5 seconds, so a flood of
made-up ids cannot become a flood at the gateway. It stores nothing, holds no secrets and logs no ids.

## For the platform team
- **Image:** `docker build -t mis-pixel-relay .` (Node 22 Alpine, no dependencies, runs as the non-root `node` user, about 230 MB with the base image).
- **Port:** `8080` (override with `PORT`). Health check: `GET /healthz`. A `HEALTHCHECK` is built in.
- **Environment:** `GATEWAY_URL` (optional; the default is the live gateway, `CENTRAL_WEBAPP_URL` in `shared/Config.gs`). No secrets.
- **Resources:** a few MB of memory and almost no CPU; two replicas for availability is plenty. It is stateless.
- **Exposure:** it must be reachable from the public internet over HTTPS — mail clients load the image. Terminate TLS at your ingress / load balancer.
- **Hostname:** `links.moveinsync.com` (checked: no existing DNS record). Do not use `go.` (Pardot) or `track.` / `t.` (in use).
- **Egress:** it calls the gateway on `script.google.com` over HTTPS.
- **Behind a load balancer:** keep-alive is set to 65 s, above the usual 60 s idle timeout.

## After it is live
Check `curl -sI "https://links.moveinsync.com/o.gif?px=00000000000000000000000000000000"` shows `200` and
`content-type: image/gif`. Then set `TRACKING_PIXEL_BASE = 'https://links.moveinsync.com/o.gif'` in `shared/Config.gs`,
run `bash scripts/sync-shared.sh`, and redeploy the agent. Only mail sent afterwards uses it; to undo, set it back to `''`.

## Moving it later
Mail already sent keeps working wherever this runs, because it carries the `links.moveinsync.com` name. Move the
container, keep the certificate for that name ready, then change the DNS target.

## What it cannot fix
Apple Mail and Gmail can fetch the pixel without a person reading. Results already separates "likely human opens"; a
click or a reply is the reliable signal.

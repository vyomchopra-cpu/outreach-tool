# Tracking pixel relay

A tiny service that serves `/o.gif?px=<id>` as a real 1x1 GIF and passes the open to the tool's gateway. It exists
because the gateway (Google Apps Script) cannot serve an image or sit on a company hostname.

| Request | Answer |
|---|---|
| `GET` / `HEAD /o.gif?px=<32 hex>` | `200 image/gif`, never cached. A well-formed id is then passed to the gateway in the background |
| `GET /healthz` (and `/`) | `200 ok` — for the liveness, readiness and startup probes |
| anything else | `404` |

All of these also work under a context path the ingress adds (`/pixel/o.gif`, `/pixel/healthz`), whether or not the
platform strips it. It never fails the image even if the gateway is down, relays only well-formed ids, caps forwards in
flight at 25 and ignores the same id seen again within 5 seconds. It stores nothing, holds no secrets and logs no ids.
No dependencies. Port from `PORT` (default 3000, the platform's Node default); optional `GATEWAY_URL` (default: the live gateway).

## Onboarding through DIA (Service Onboarding)

DIA builds a service from a **Bitbucket** repository in `moveinsync-engineering` and sets up the cluster, ingress and DNS
itself after a lead approver and DevOps approve. Use **New Service** mode (this service is not running in any cluster yet;
the *Existing Service* tab is only for moving a running service between clusters).

**1. Repository.** Request it at the Deployer (`my-repository-requests`): name `mis-outreach-pixel`, then push this folder:

```bash
git clone git@bitbucket.org:moveinsync-engineering/mis-outreach-pixel.git
cd mis-outreach-pixel
cp -R /path/to/outreach-tool/tracking-relay/{server.mjs,package.json,Dockerfile,.dockerignore,README.md} .
git add . && git commit -m "Open-tracking pixel relay" && git push -u origin master
```
DIA refreshes its repository list hourly, so a new repository can take up to an hour to appear in the form.

**2. The form** (values to enter):

| Field | Value |
|---|---|
| Mode | New Service |
| Service Name | `mis-outreach-pixel` (lowercase letters and hyphens only — no digits) |
| App Type | Node (backend) |
| Node Version | 22 (DIA builds 18 and 22 for PROD; it cannot build 16, 20 or 24) |
| Entry Point File | `server.mjs` |
| Target Environment / Region | PROD / Singapore (`mis-prod-sg`) |
| Base Domain | `moveinsync.com` |
| Internal Service | **off** — mail clients on the internet must reach it |
| Domain | `https://links.moveinsync.com` (Domain Check should say "Not in Route53 yet: free"; it has no DNS record today) |
| Context Path | `/` preferred. If DIA insists on a prefix, use `/mis-outreach-pixel` — the service works either way |
| Liveness / Readiness / Startup URL | `/healthz` (or `/mis-outreach-pixel/healthz` if you used that prefix) |
| Metrics Path | empty (the form pre-fills one — delete it) |
| Git Repository / Branch | `mis-outreach-pixel` / `master` |
| Functional Area | no GTM entry exists in the list — agree one with the approver |
| Primary Approver | KDV Prasad |

Container port 3000 matches DIA's Node default, so the Inferred Baseline Specs need no change. The guide lists the Repo Check
rules for Spring Boot only; for a Node service read the panel and fix anything it marks red.

**3. After it is Onboarded** (History tab, then deploy from the Deployer):
`curl -sI "https://links.moveinsync.com/o.gif?px=00000000000000000000000000000000"` must show `200` and `content-type: image/gif`.
Then set `TRACKING_PIXEL_BASE` in `shared/Config.gs` to `https://links.moveinsync.com/o.gif` (include the context path if one was
used), run `bash scripts/sync-shared.sh`, and redeploy the agent. Only mail sent afterwards uses it; set it back to `''` to undo.

## Docker
`docker build -t mis-pixel-relay .` then `docker run -p 3000:3000 mis-pixel-relay`. Node 22 Alpine, non-root, built-in health check.

## What it cannot fix
Apple Mail and Gmail can fetch the pixel without a person reading. Results separates "likely human opens"; a click or a reply is the reliable signal.

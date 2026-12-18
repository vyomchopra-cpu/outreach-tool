# Tracking pixel relay

A tiny service that serves `/o.gif?px=<id>` as a real 1x1 GIF and passes the open to the tool's gateway. It exists
because the gateway (Google Apps Script) cannot serve an image or sit on a company hostname.

| Request | Answer |
|---|---|
| `GET` / `HEAD /o.gif?px=<32 hex>` | `200 image/gif`, never cached. A well-formed id is then passed to the gateway in the background. The old fixed address: mail sent before 0.26.0 uses it |
| `GET` / `HEAD /<x>/<32 hex>.gif` or `.png`, `/<x>/<32 hex>/<name>.gif` or `.png` | the same, with the type taken from the extension. These are the rotated addresses the tool writes since 0.26.0 (`pixelTag_` in `shared/Tracking.gs`) |
| `GET /healthz` (and `/`) | `200 ok` — for the liveness, readiness and startup probes |
| anything else | `404` |

**Rotation.** Each answer is one of 18 transparent images per type (1x1, 1x2 or 2x1, in different invisible colours),
so the bytes differ from request to request. The tool also varies the address shape and the `<img>` tag per mail, so
no fixed pattern repeats across sends.

**Order when changing routes:** deploy this service first, then the tool. `scripts/deploy-all.sh` refuses to deploy the
tool while a rotated address (`/a/<zeros>/logo.png`) does not answer `200 image/png`.

All of these also work under a context path the ingress adds (`/pixel/o.gif`, `/pixel/healthz`), whether or not the
platform strips it. It never fails the image even if the gateway is down, relays only well-formed ids, caps forwards in
flight at 25 and ignores the same id seen again within 5 seconds. It stores nothing, holds no secrets and logs no ids.
No dependencies. Port from `PORT` (default 3000, the platform's Node default); optional `GATEWAY_URL` (default: the live gateway).

## Where it runs (checked 18 Dec 2026)

It runs in the **internal-tools** cluster (`internal-tools-mum`, Mumbai), not in production: the first request (DIA #371,
PROD Singapore) went live but the Deployer step was rejected with "Onboard in Internal tools cluster, not in production".
DevOps then set up the internal copy. It must stay open to the **public internet**, because recipients' mail apps load the image.

| Address | Goes to |
|---|---|
| `https://links.moveinsync.com` (the one used in mail) | the internal-tools copy. DevOps moved it on 18 Dec 2026; DNS points at the `int-tools-mum-public` load balancer |
| `https://mis-outreach-pixel.moveinsync.com` | no longer resolves. Use `links.moveinsync.com` |

Central builds come from `mis-ci.yml` on `master` (TO-29900, merged 18 Dec 2026). Checked after the move: `/healthz` says
`ok`, `/o.gif` returns the image, and real opens from sent mail reach the gateway and are counted. The PROD Singapore copy is
left in place.

## Onboarding through DIA (Service Onboarding)

DIA builds a service from a **Bitbucket** repository in `moveinsync-engineering` and sets up the cluster, ingress and DNS
itself after a lead approver and DevOps approve. These steps are for setting it up again from nothing. While the service is
already running in internal-tools, DIA says "nothing to onboard there" and keeps Submit greyed out (in New Service and Existing
Service mode alike), so changes to the domain or to who can reach it go through DevOps.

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
| Target Environment | **INTERNAL** — choose this first; the rest of the form depends on it. The region is fixed to Mumbai |
| Mode | New Service |
| Service Name | `mis-outreach-pixel` (lowercase letters and hyphens only — no digits) |
| App Type | Node (backend) |
| Node Version | 22 |
| Entry Point File | `server.mjs` |
| Who Can Reach It | **Public** ("Open to anyone on the internet"). Not Private (the default) and not Behind Office Network: a recipient's mail app is on neither, so no open would ever count. The user guide does not mention this option |
| Domain | `links.moveinsync.com` |
| Context Path | `/` preferred. If DIA insists on a prefix, use `/mis-outreach-pixel` — the service works either way |
| Profile | `prod` (pre-filled) |
| Liveness / Readiness / Startup URL | `/healthz` (or `/mis-outreach-pixel/healthz` if you used that prefix) |
| Metrics Path | empty (the form pre-fills one — delete it) |
| Git Repository / Branch | `mis-outreach-pixel` / `master` (pick the repository from the dropdown; typed text is not kept) |
| Functional Area | no GTM entry exists in the list; the running service is under "Analytics" |
| Primary Approver | KDV Prasad |

Container port 3000 matches DIA's Node default, so the Inferred Baseline Specs need no change. The guide lists the Repo Check
rules for Spring Boot only; for a Node service read the panel and fix anything it marks red.

**3. The build file.** DevOps adds `mis-ci.yml` to the repository in a pull request; the central build needs it on `master`.

**4. After it is live:** `curl -sI "https://links.moveinsync.com/o.gif?px=00000000000000000000000000000000"` must show `200`
and `content-type: image/gif`. Also open `https://links.moveinsync.com/healthz` on a phone using mobile data, with Wi-Fi and VPN
off: it must say `ok`. A check from an office computer cannot prove the address is public.
`TRACKING_PIXEL_BASE` in `shared/Config.gs` is `https://links.moveinsync.com/o.gif` (include the context path if one was used);
`bash scripts/deploy-all.sh` tests, checks the image and deploys. Only mail sent afterwards uses it; set it back to `''` to undo.

## Docker
`docker build -t mis-pixel-relay .` then `docker run -p 3000:3000 mis-pixel-relay`. Node 22 Alpine, non-root, built-in health check.

## Behaviour worth knowing
A request it cannot parse (for example `GET //`) is answered with `400`; it must never throw, because one uncaught error ends the
process and every open stops being counted until the platform restarts it. A test covers this (`test/qa.mjs`).

## What it cannot fix
Apple Mail and Gmail can fetch the pixel without a person reading. Results separates "likely human opens"; a click or a reply is the reliable signal.

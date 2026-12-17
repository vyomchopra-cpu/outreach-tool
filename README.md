# MIS Outreach — internal email outreach tool

Schedule and send marketing outreach **from senior leaders' own Gmail accounts**, run by
2–3 admins, without the tool or the admins ever gaining read access to those inboxes.

Status: **built and in pilot** — see `CHANGELOG.md` for the current version, `docs/AUTO_FLOW.md` for the Send flow, and `docs/HANDOFF.md` for the deployments.
Design by Opus, implementation by Sonnet. Read `docs/BUILD_ORDER.md` first.

---

## The promise, and why it is structural

> "We can send as you. We can never open or read what your emails say."

This is enforced by **OAuth scope**, not by policy. The sender agent holds
`gmail.send`, `gmail.settings.basic`, `gmail.metadata` and `gmail.labels` (add
labels, nothing in a message). Message bodies and snippets are not merely un-fetched — they are unavailable to the granted token. It does
see who a message is from and its subject (`gmail.metadata`), and the approval page and invite say so in the same words as Google's screen.
An exec can verify this on the consent screen before clicking Allow.

If that promise ever weakens, the product is dead. Hence the hard rules below.

---

## Hard rules

These are the equivalent of the Gmail Rewriter's "never redeploy as Anyone" rule.
Breaking any of them is a release blocker, and `test/qa.mjs` fails the build.

1. **Never acquire a scope that can read mail.** `GmailApp` is banned outright —
   it silently pulls the full `https://mail.google.com/` scope (read, compose,
   send *and permanently delete all your email*), which destroys the entire
   trust proposition on the consent screen.
   **`MailApp` is explicitly allowed** and is the fallback send transport: its
   scope is `script.send_mail`, strictly send-only, unable to read, list, or
   search a single message. The rule is about scope, not about class names —
   see `docs/GCP_CONSTRAINT.md` for why the fallback exists (this Workspace's
   regular users cannot enable the Gmail API on their own scripts' Cloud
   projects, so a path with no Google Cloud dependency is mandatory, not
   optional).
2. **Never add `gmail.modify`, `gmail.readonly`, or `https://mail.google.com/`.**
   No feature is worth it. If a feature seems to need it, the feature is wrong.
3. **No exec OAuth token is ever transmitted to, or stored by, the central system.**
   The token is minted inside the exec's account and used inside the exec's account.
   There is no credential of theirs for us to leak.
4. **Reply and message bodies are never fetched, stored, logged, or displayed.**
   Tier B sees envelope headers only.
5. **Every send is `multipart/alternative`** — a real `text/plain` part alongside
   the HTML, both generated from one source by one renderer.
6. **Sends outside the window or over cap are impossible, not discouraged.** The
   guard lives in the agent, at the moment of send, not only in the admin UI.
7. **Redeploy the existing Apps Script deployment.** A new deployment gets a new
   URL and reaches nobody.

---

## Architecture in one picture

```
Admin Console  (Apps Script web app, domain-locked + admin allowlist)
      │
      ▼
Central Sheet  campaigns · recipients · queue · events · suppression · senders
      ▲                                    │
      │ POST status, signals               │ GET due jobs  (5-min poll)
      │                                    ▼
Sender Agent  ── one per exec, runs INSIDE their Google account ──
      │        gmail.send · gmail.settings.basic · gmail.metadata · gmail.labels
      ▼
  Gmail REST API
```

Pull, never push. The central system cannot send — it can only publish work that
an exec's own agent chooses to pick up. Full rationale, including why
domain-wide delegation was rejected, is in `docs/ARCHITECTURE.md`.

---

## Layout

```
admin/          Console: campaign builder, preflight, scheduling, health, store
  Code.gs         doGet, auth gate, client config
  Store.gs        THE ONLY file that touches the Sheet API
  Campaign.gs     create/edit/preview campaigns, seed sends
  Recipients.gs   CSV import: validate, dedupe, suppression, sticky sender
  Preflight.gs    the blocking gates a campaign must clear
  Schedule.gs     queue building, canary, exec approval, kill switch
  Health.gs       one-call snapshot for the health dashboard
  Manual.gs       manual suppression / reply recording, sender fleet
  ui/             Index (shell + all JS) + tab partials

gateway/        Machine API the agents call. Separate project for a real
                reason — see docs/ARCHITECTURE.md before changing it.

agent/          Runs inside each exec's own Google account
  Onboard.gs      registration, trigger, labels/filters (best-effort)
  Sender.gs       the 5-min tick: poll, render, send, report
  Transport.gs    Gmail REST or MailApp, chosen at runtime
  Signals.gs      Tier B reply/bounce/unsub scanning (header-only)
  Diagnostics.gs  ?diagnose=1 — probe every capability
  Web.gs          the exec-facing routes

shared/         Synced into all three projects by scripts/sync-shared.sh
test/           qa.mjs (run before every release) + fixtures/
docs/           Architecture, schema, governance, analytics, test plan
```

Day-to-day operation should never need this repo — the console's
**Operations** tab carries the agent links, the current rules, and the
troubleshooting order.

## Governing decisions (locked)

| Decision | Choice |
|---|---|
| Scope tier | **B** where the Gmail API is reachable; degrades to send-only + manual filters otherwise — see `docs/GCP_CONSTRAINT.md` |
| Campaign shape | **Single-touch** (`ALLOW_MULTI_TOUCH = false`) while reply detection is unavailable |
| Sending domain | **Primary corporate domain**, strict governance + per-sender auto-pause on bounces |
| Send window | 09:00–17:00, business days, sender- or recipient-local — chosen per campaign |
| Daily cap per mailbox | 10 → 15 → 20 ramp |
| Content | HTML + plain-text alternative, lightweight semantic HTML |
| Sender pool | 1–2 execs for pilot, config array — grows without code changes |
| Central store | Google Sheet behind `Store.gs`, swappable |

## QA

```bash
node test/qa.mjs
```

Must pass before every release. No exceptions, same as the rewriter. If you are picking this repo up cold, start at `docs/HANDOFF.md`.

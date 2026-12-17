# Handoff — where this stands and how to resume

Rewritten 2026-12-17. Read this cold: it assumes nothing carried over from the conversations that produced it. The August 2026 version of
this file described the first build and one IT blocker; that is long resolved, so it was replaced.

## Update, 2026-12-17 ~19:15 IST — read this first (version 0.25.1, **deployed**)
**Live now is 0.25.1**, deployed from branch `skip-reasons-and-utf8` (commit `ec735ee`, PR #15 still open: merge it so `master`
matches live) to gateway @46, agent @53, console @59 with `scripts/deploy-all.sh`. Ships: every subject and text/HTML part sent as
UTF-8 (symbols no longer arrive as "?"), the tracked-link hop moves the whole tab (`trackedLinkPage_`, `gateway/Tracking.gs`),
and skip reasons (replied / opted out / bounced) on lists and the Checks step. `node test/qa.mjs` → **210 passed**.
**NOT yet confirmed:** senders showing 0.25.1 on Health; a real email to our own inbox showing symbols intact and a PDF attached.
Decision: Akash's campaigns leave "Count link clicks" **off** (links go straight to the site, no hop).
The 0.24.1 and 0.25.0 sections were never written here; see `CHANGELOG.md` for those.

## Update, 2026-12-17 later that night (version 0.24.0, deployed)
**Live now is 0.24.0** (PR #10 merged as `b4b7fcd`; deployed gateway @42, agent @49, console @56 with `scripts/deploy-all.sh`).
After this deploy, NOT yet confirmed: the console opened once (adds the `Campaigns.preflight_overrides` column), senders showing 0.24.0
on Health, and the new button clicked through in the live console.

New in 0.24.0: **an admin can waive two content rules for one campaign** (`node test/qa.mjs` → **204 passed**).
- **Which rules:** `unsubscribe_present` (no opt-out line) and `link_limit` (more than one link), and no others (`preflightOverridable_`,
  `admin/Preflight.gs`). Both still block everyone by default.
- **Path:** Checks step (`admin/ui/NewCampaign.html`, "Send anyway (admin)") → `reviewDraft` marks the line `overridden` → `startAutoCampaign`
  → `createCampaign_` saves `Campaigns.preflight_overrides` and logs `config_change` / `preflight_override` → `runPreflight_` turns a waived
  failure into a non-blocking one, so the launch gates agree with the Checks step.
- **Members:** never offered it; a waiver they send is dropped in `reviewDraft_`, `assertMemberMaySend_` and `createCampaign_`.
- **Know:** a campaign waived past the opt-out rule goes out with no opt-out address in the body. The simple editor still adds the line
  itself, so that waiver only matters in HTML mode. The old Launch screen honours a saved waiver but cannot set one.

## Update, 2026-12-17 night (version 0.23.0, merged and deployed)
**Live then was 0.23.0** (PR #8 merged as `c8784ff`; deployed gateway @41, agent @48, console @55). `master` matches what is live.
After this deploy, NOT yet confirmed: the console opened once (adds the two Campaigns columns and the `Attachments` tab), senders showing 0.23.0 on Health.

New in 0.23.0: **one optional attached file per campaign** (`node test/qa.mjs` → **203 passed**).
- **Where the file lives:** the central Sheet, new tab `Attachments`, as base64 text in 45,000-character pieces (a cell holds 50,000),
  each prefixed `b64:` so a piece starting with `+` or `=` is not read as a formula. The campaign row records `attachment_name` and
  `attachment_bytes` (two new Campaigns columns), so "does it have one?" never reads the file. Not Drive: the console can only read
  Drive and the gateway and sender apps cannot touch it; adding that permission would send every sender back through Google's
  consent screen. **No new permission is needed for this feature.**
- **Path:** Send screen (`admin/ui/NewCampaign.html`, `drawAttachment`) → `startAutoCampaign` checks it before creating anything
  (`attachmentInputProblem_`) and saves it (`saveAttachment_`, `admin/Attachment.gs`) → a sender's app sees `job.campaign.attachment_name`,
  calls the new gateway action `fetchAttachment` once per check-in (`attachmentForJob_`, `agent/Sender.gs`) → `buildMimeMessage_`
  wraps the text/HTML pair in `multipart/mixed` and adds the file (`shared/Mime.gs`); the MailApp fallback attaches a blob.
- **Rules:** allowed kinds and the 2 MB limit are in `shared/Attachment.gs` (`ATTACHMENT_TYPES`, `ATTACHMENT_MAX_BYTES`). The type comes
  from the file's ending against that list, never from the browser. `fetchAttachment` only answers a sender with mail queued on that campaign.
- **Checked:** the test suite, and a run in the local UI harness (pick a file, wrong kind and too-big refused, Checks line, Send, campaign page).
- **NOT checked:** a real email with a real file through Gmail. In particular whether Gmail's send call accepts a message near the 2 MB limit
  (the file grows by a third twice on the way), and how long a check-in takes when it has to fetch a large file. Send a small PDF and a
  near-2 MB PDF to our own inboxes first. Files are never deleted from the `Attachments` tab: clear old campaigns' rows by hand if it grows.

## Update, 2026-12-17 late (branch `reoon-hold-and-capacity`, version 0.22.1, merged and deployed)
PR #5 and PR #6 are **merged** (`5454a4a`, `c65dc2c`), so `master` matches what is live (gateway @39, agent @46, console @53).
On top of that, in this branch (`node test/qa.mjs` → **198 passed**):
1. **Reoon held back.** `REOON_ENABLED = false` in `shared/Config.gs`; `reoonConfigured_` returns false whatever key is saved, so
   `verificationOn` is false everywhere and no list is blocked. To switch it back on without a deploy set Script Property
   `REOON_ENABLED` = `true` on the console project. Root cause of the 403 is NOT investigated (key or plan).
   With checking off, the first-five step releases by itself only when every sender in the campaign has reply/bounce detection on and none of
   the first five bounced in the hour (`canaryHealth_`); otherwise it says "Needs a person". Both real senders have detection on.
2. **Daily limit per sender, admin only, max 200.** `setSenderDailyCap` (`admin/Health.gs`), `GOVERNANCE.maxDailyCapOverride`,
   `capForSenderToday_` (override now wins over the ramp up to 200; it used to be clamped to 20). Control: Admin → Health → "change daily limit".
   Pacing scales: `pacedHandout_` hands out `ceil(cap / 80)` per check-in (1 at 20 a day, 3 at 200), and the sender app sleeps 25-50 s
   between two emails in one check-in (`agent/Sender.gs`), so **the agent must be deployed too**.
   Not checked: Gmail's own daily sending limit for the account, and what 200 cold emails a day does to a mailbox's reputation.
**Done:** deployed (gateway @40, agent @47, console @54). The list in the section below still stands.

## Update, 2026-12-17 evening (branch `optional-checks-and-results`, PR #6, deployed and since merged)
**Deployed 2026-12-17 from this branch (commit `c79d083`): gateway @39, agent @46, console @53.** PR #6 (https://github.com/vyomchopra-cpu/outreach-tool/pull/6)
and PR #5 are both still open, so `master` is behind what is live: merge #5 then #6 before deploying anything else from `master`.
Built on top of `restart-checks-in` (PR #5, still open). Version bumped to **0.22.0** because a column was added (`Campaigns.skip_checks`);
the console adds the header by itself on first load after the deploy (`migrateSchemaIfNeeded_`). `node test/qa.mjs` → **195 passed**.
1. **Test email + first-five check are optional.** `skipChecks` on `startAutoCampaign` → `Campaigns.skip_checks = '1'`; `advanceCampaign_`
   goes `awaiting_approval → releasing → running` (approval and preflight still apply). Admin only: `assertMemberMaySend_` forces it off.
   Box is under "More options" on the Send screen (`ncSkip`).
2. **Burst fix (found in Test_1: six emails in 19 seconds).** `pollDueJobs` hands out at most `GOVERNANCE.maxProspectSendsPerPoll` (1) prospect
   email per check-in and none inside `minSendGapMinutes` (4) of that sender's last one (`pacedHandout_`, `lastProspectSentAt_`).
   Side effect: a sender tops out at about 12 an hour, which is above the 20-a-day cap, so nothing is slower in practice; a fixed interval
   under 5 minutes is not honoured.
3. **Results by person** on the Campaigns screen (`cmPeople` in `admin/ui/Campaigns.html`): sent / opened / clicked / replied per name,
   filters, CSV download. `campaignResults` and `exportCampaignCsv` are now member functions limited to the caller's own campaigns.
   Reply time comes from `Signals.matched_recipient_id`. New Clicks tile (`campaignMetrics_`).
4. **Merge values.** Two real bugs: a custom-column tag could never launch (checks ran against a sample person with no custom
   columns → `preflightSample_`), and blanks were only found at send time (→ `missingMergeValues_`, check `merge_values_for_everyone`,
   in both `runPreflight_` and the Checks step).
5. **Simulation:** `simWorld_` in `test/qa.mjs` runs the console and the gateway on one fake Sheet with a movable clock. The 200-person
   run (2 fully ramped senders) finishes in 6 working days, max 20 a day per sender, closest pair 5 minutes apart.
**Live state read from the Sheet at ~10:20 UTC:** Test_1 all 6 sent (10:08:30–10:08:49 UTC, the burst). Tracking has 5 opens and 2 clicks
for it. Both real senders report `gmailApi: true, signals: true` on 0.21.0, so replies and bounces are visible. Every Test_1 recipient has
`verify_status = error_http_403`: **the Reoon address check is failing with HTTP 403** (key or plan), so nothing is being verified.
**Not verified:** nothing was clicked through in the live console; the new screen parts were not checked in a browser against live data.
**Next:** merge #5 and #6; open the console once so it adds the `skip_checks` header; run one real internal campaign with link-click
counting ticked and confirm the spacing, the per-person list and the download on live data; fix the Reoon 403.

## One-line status
The tool is built, deployed and in pilot (version 0.21.0, released 2026-12-15). A QA pass plus a CTO-lens review (the "Akash review")
found gaps. **PR #1 is merged (`f8d1f32`) and the three Apps Script projects were redeployed on 2026-12-17** to their existing
deployment ids: gateway @38, agent @45, console @52 (the last redeploy, 2026-12-17, shipped PR #4: no scheduling into the past, approval is not a check-in, alert email carries the restart link; PR #3 earlier: the invite link says "already approved"). **The pixel relay container (`tracking-relay/`) has NOT been redeployed**: its owner must do it
to get the 400 fix, and until then `GET //` can still crash the live relay (do not probe it that way).

## Where the work is
- Repo: `/Users/vyomgauravchopra/Projects/outreach-tool` · GitHub `vyomchopra-cpu/outreach-tool`
- **PR #1** `qa-safety-fixes` → `master`, **merged** as `f8d1f32` (merge commit; branch commits `38ec636`, `e09e754`, `a5d450b`): https://github.com/vyomchopra-cpu/outreach-tool/pull/1
- Tests: `node test/qa.mjs` → **184 passed, 0 failed**. Run it first on any machine to confirm the code is intact.
- Source of truth for shared code is `shared/*.gs` and `admin/Store.gs`. `admin/shared/`, `agent/shared/`, `gateway/shared/` and
  `gateway/Store.gs` are generated by `bash scripts/sync-shared.sh` and are gitignored. **Run the sync before running tests or pushing.**
- Design reasoning: `docs/ARCHITECTURE.md` (read before changing anything architectural). Changes in plain words: `CHANGELOG.md` → Unreleased.

## What PR #1 changed (all with regression tests that fail on the old code)
1. **Mail header injection:** a line break in a merged subject, display name or address could add a hidden Bcc. `shared/Mime.gs` now flattens every header.
2. **Open redirect:** `gateway/Tracking.gs` forwards a tracked link only for a real send, and only to a host that campaign's body links to
   (per-person merge-tag links skip the host check). If the Sheet cannot be read it falls back to the old behaviour on purpose.
3. **Relay crash:** `tracking-relay/server.mjs` answers an unparseable request (`GET //`) with 400 instead of dying.
4. **Bounces pause one sender, not everyone:** rule is 2+ bounces, 10+ sends, over 3%, across the last 7 days (counted since the last resume).
   Config in `GOVERNANCE` (`shared/Config.gs`). A bounced address is put on the never-email list (`Suppression.reason = bounce`).
   Home shows "X is paused" with a Resume button (`resumePausedSender` in `admin/Issues.gs`). Pause state lives in `Senders.status = paused`
   plus `Control` rows `sender_paused:<email>` and `bounce_baseline:<email>`.
5. **Any reply holds that person out of every later campaign** (`Suppression.reason = replied`). Decision made with the user: the agent reads
   headers only, so it cannot tell "stop" from "interested"; option (a) conservative. To release someone, delete their Suppression row.
6. **Approval window:** the Checks step warns when a sender's approved days end before their share of the list is done; Home raises
   `window_lapsed` when a lapse (within 30 days) leaves mail waiting.
7. **Approval page and invite match Google's consent screen**; a test fails if a permission in `agent/appsscript.json` has no words.
8. **Outside test access closed:** `EXTERNAL_TEST_DELEGATORS` emptied, sender app manifest back to `DOMAIN`, personal Gmail seed inbox removed,
   and `senderState_` / gateway refuse any account outside `@moveinsync.com`. Also dropped the unused `userinfo.profile` scope.

## The Akash review: what is and is not done
| # | Gap | Status |
|---|---|---|
| 1 | Never proven on real traffic | **Not done — you must do it:** one real campaign from your own ID showing a bad address, a reply and an opt-out in the console |
| 2 | Bounce stop too twitchy / blind | Done in PR #1 (code) |
| 3 | Address checking won't prevent bounces (Reoon `quick` mode; bad buckets only removed by hand) | **Not done.** `REOON_MODE` is still `quick`; no auto-skip of risky buckets at launch |
| 4 | Bounced addresses can be mailed again | Done in PR #1 |
| 5 | A "stop" reply is not honoured | Done in PR #1 (any reply suppresses) |
| 6 | Replies have no owner | **Not done.** Replies are held back but nobody is assigned; needs an assign flow on Home |
| 7 | Volume vs approval window | Done in PR #1 (warning + Home issue) |
| 8 | Test access still open | Code done in PR #1. **Live step left:** revoke the `vyom2724@gmail.com` approval in the console and redeploy the agent |
| 9 | Approval page understates the grant | Done in PR #1 |
| 10 | Never-email list empty | **Not done — you must do it:** load past opt-outs from GMass, Instantly and Apollo |

**Fix soon / UI items, all still open:** client-accounts-only-through-CS-Hub rule (needs a CS Hub contact source); bounce notices from the
recipient's own mail server are likely missed (only Gmail's are labelled); wizard says "ready" while Diagnostics shows no recent heartbeat;
tracking image vs the "no pictures in a first email" rule (run the built-in tracking check on `links.moveinsync.com`); complaint rate is typed
in by hand; test inboxes are Gmail-only (add `@moveinsync.com` Outlook / Apple Mail seeds in `SEED_MAILBOXES`); no holiday calendar (mail goes
out 25 Dec and 1 Jan); confirm the footer entity name and address; live Home says "Nothing needs you" for a dead sender with nothing queued;
Admin still has four "Old:" tabs, seven stat cards, a 10-column funnel table and raw-JSON audit trail; the Alerts tab and Diagnostics show the same
alerts twice; the console can show your own access as "expired" (`admin/Access.gs` treats a blank `expires_at` as expired — likely cause, unconfirmed);
wizard panel colours are decoration.

## Code-quality review of PR #1 (/thermo-nuclear-code-quality-review) — verdict was "changes requested"; applied in the follow-up commit
Applied:
1. One alert for bounces: `detectBounceRate_` deleted; the paused sender (`pausedSenderIssues_`) is the only alert. Old open `bounce_rate` issues clear themselves.
2. `pollDueJobs` and `heartbeat` use `senderState_` (new `agentStatus` field: revoked / expired / the row's status); `senderSendingExpired_` deleted.
3. `retireRecipient_` handles reply and bounce in one place and writes the suppression first (a test fails if that order changes).
4. Health `bounce_rate` is that day's figure again; the pause rule reads `recentBounceStats_` only.
5. `desiredIssues_` split into `pausedSenderIssues_` / `lapsedWindowIssues_`; `approvalWindowChecks_` extracted from `reviewDraft`.
6. Every mail header goes through `mimeHeader_`; tracked links go through `resolveTrackedLink_` / `isCleanWebUrl_`.
7. Tests: expiry test checks behaviour, access test evaluates `Config.gs` in a vm instead of regex-parsing it.
Deliberately NOT applied:
- Moving the pause reason and bounce baseline into `Senders` columns. The Sheet's headers are only rewritten when `AGENT_VERSION` changes
  (`migrateSchemaIfNeeded_`), so a deploy without a version bump would leave the new columns unwritable and Resume would silently re-pause. The keys now live
  only in `admin/Store.gs` behind `senderPauseReason_` / `bounceBaselineMs_`. Revisit at the next versioned release.
- Splitting `test/qa.mjs` (3.4k lines, one file with the shared `check` harness) by area — a separate, mechanical change.

## Live state, 2026-12-17 about 15:20 IST (read from the Sheet, nothing was changed)
Context: the user (Vyom) is running the first real test campaign, **Test_1** (id `c1e088cac`, 6 people, auto mode, requested and run by Vyom, **sending as
anamika.sinha@moveinsync.com**), to prove the flow on someone else's ID. Switching Claude accounts mid-session; this section is the hand-over.
- Anamika approved via the invite link at 09:20 UTC but her sender app only started checking in at ~09:40 UTC (it had to be run once; her `?tick=1` link
  runs a poll in the browser and shows "Worked" or the error). Her Senders row now shows agent_version 0.21.0 and recent heartbeats, **but
  `capabilities.signals = false`** (gmailApi true): replies and bounces are NOT visible for her yet, so the page says "Can't see replies/bounces yet".
  Her window ends 2026-12-25.
- Test_1 is in **canary_wait** (note "First sends scheduled — checking them before the rest go out"). The test email reached Vyom (seed sent 09:40:44 UTC).
  Five prospect rows are `pending` in Queue (attempts 0), one person still unscheduled. After the five send there is a 60-minute soak, then
  release: automatic only if >=95% of the list is verified safe (signals are off), otherwise the page says "Needs a person" and Vyom releases the rest by hand.
- The Sheet is `SHEET_ID` in `admin/Store.gs`. The Google Sheets connector's get_values worked (it failed twice, then succeeded). Do not read `Senders` column I
  (secret_hash). Campaigns, Queue, Senders, Suppression, Control, Events are the useful tabs.
- **Correction (09:52 UTC check):** the "5 emails more than an hour late" alert was only partly a false alarm. The slots really were in the past (finding 1, now
  fixed in code), BUT Anamika's sender app has checked in only once, at 09:40:38 UTC, which was her manual `?tick=1` run (her row had a blank agent_version before that).
  Her 5-minute timer has never fired, so the five emails stay pending. **She must open `<agent url>?repair=1` (domain form
  `https://script.google.com/a/macros/moveinsync.com/s/<AGENT_ID>/exec?repair=1`) and click "Start it now", then `?tick=1` once to send them.** Re-check Senders.last_heartbeat
  afterwards: it must advance every ~5 minutes.
- `vyom2724@gmail.com` is still an active Senders row (expires 2026-12-25) until revoked in Admin → Access → "stop".

### Found in live testing: fixed in branch `live-test-fixes` (PR #4), **not merged or deployed yet**
1. Mid-day launches scheduled into the past: `dueAtNotInPast_` (`shared/Schedule.gs`) squeezes today's slots into the rest of today's window, or moves them to the
   next business day; used by `planForSender_` when no fixed interval is set.
2. Approval no longer stamps `last_heartbeat` (`approveDelegation`, gateway); the test-email note says "queued"; `AUTO_SEED_WAIT_MINUTES` is 30, not 120.
3. A stuck-sender alert email now gives the admin the sender's restart link to pass on, not only the console link.
4. Anamika's `signals=false`: not a bug beyond ordering. The agent reports capabilities in the heartbeat BEFORE it runs its inbox scan, so the first tick of any new sender
   always says false and the next tick says true. Hers did not tick again because her timer is not running (see the correction above). Nothing to change in code.
Tests: four new checks in `test/qa.mjs` (189 pass), each failing against the old code.
Remaining idea, not done: a sender whose app has checked in once but whose timer never fires is only flagged after 30 minutes of silence; a faster "checked in once, never since" signal would catch it earlier.
Earlier fixed in this session and deployed: invite link now says "already approved" instead of asking again (PR #3, merged `5499b96`, gateway @37, agent @44, console @51).

## Update, 2026-12-17 10:01 UTC (15:31 IST) — read this first
**State of Test_1 (`c1e088cac`):** status `running` (released 09:53:03 UTC), all 6 prospect rows still `pending` in Queue (their due times are in the past because they were scheduled before the
fix in PR #4 was deployed), 0 sent. **Anamika's `Senders.last_heartbeat` is still 09:40:38 UTC (her one manual `?tick=1`).** Her 5-minute timer has never fired, so nothing sends.
Next real-world step (hers, not code): open the agent link while signed in as herself, first with `?tick=1` (runs one poll in the browser: sends the 6, or shows the error), then `?repair=1`
"Start it now" (installs the timer), and confirm `last_heartbeat` then advances every ~5 minutes. Her `?whoami=1` page shows whether a timer exists and what the last tick said. Replies/bounces
stay "can't see yet" until her second automatic check-in (the first tick of any sender reports signals=false). Test emails (seed) carry no tracking, so opens/replies on them are not counted.

**Open work, in branch `restart-checks-in` (commit `8fbe59e`, PR #5), NOT merged, NOT deployed:** `?repair=1` now also runs one check (`checkNowHtml_` in `agent/Web.gs`, shared with `?tick=1`), so a
restart reports in and sends at once, and the stuck-sender alert text says so. 190 checks pass; the new check fails on old code.
**Decided but NOT built yet (the user asked "can we fix this in the backend so it is seamless?"):** make the approval page itself install the timer, verify it exists, and run the first check
right there, showing "Working" or the exact failure (`approveDelegationFromPage`, `agent/Approve.gs`, plus `agent/ui/Approve.html`). Root cause of Anamika's missing timer is unknown; ask her for her `?whoami=1` page.
**Why it cannot be fully backend:** sending from someone's Gmail needs code running in their account. The only alternative is one service account with domain-wide delegation, which `docs/ARCHITECTURE.md`
rejects on purpose, and the Google Cloud access it needs is blocked by company policy (`docs/GCP_CONSTRAINT.md`).
Other small ideas not built: an alert wording/clear for "restarted, waiting for next check-in"; a faster "checked in once, never since" signal than the 30-minute stale rule.
Latest user message was about to switch Claude accounts; the next assistant should start from this section, then `## Live state` below.

## What is still open (after the 2026-12-17 deploy)
1. Relay: whoever owns the platform behind `links.moveinsync.com` redeploys `tracking-relay/` (see `tracking-relay/README.md`).
2. In the console, revoke the `vyom2724@gmail.com` approval (the code now refuses it, but the Sheet row stays).
3. Check each sender's agent picked up the new version (console → Diagnostics, or the `agent_version` / `last_heartbeat` columns on `Senders`).
   A sender whose app was approved through an account outside `@moveinsync.com` stops working and must re-approve with a company account.
4. Add Outlook / Apple Mail seed inboxes on the company domain to `SEED_MAILBOXES`.
5. Non-code items from the Akash review: one real campaign proving a bad address, a reply and an opt-out; load past opt-outs (GMass, Instantly, Apollo).
6. Open code items: replies have no named owner or date; Reoon runs in `quick` mode; the "fix soon" list above.

## Not verified
The deploy script passed its tests and its tracking-image check, and each live deployment id was confirmed after the push, but nothing was clicked through in a browser (Home Resume button, Checks warning, approval page layout). Live data (3 sent, 0 suppressed, sender window dates) was
read from the pasted review, not from the Sheet. Deployment IDs below are from August.

## What's deployed (IDs as recorded in August 2026 — verify they still match before relying on them)

Three separate Apps Script projects, all owned by `vyom.chopra@moveinsync.com`:

| Project | Purpose | Script ID | Live deployment URL |
|---|---|---|---|
| **admin/** | Human console (campaign builder) | `1fU2VlplVQaBUl6A1bl85izkPFWFrMjNNUsJiAKUPrkP3xUF9gbIQunhg` | `https://script.google.com/macros/s/AKfycbzkVMxLpWszLRqL9ec9M3LNI0wRUtTAwadZ6eEoHxoQWuia_B6XEiObHlT5Smq3bsY/exec` |
| **gateway/** | Agent → central API relay | `1RSmATk-yCOc9omKQGLgwazaJ8DWsdw4-w9ctittDHbGuJmX3tcN7Ruoc` | `https://script.google.com/macros/s/AKfycbyLM5Wyr9S_isiYbk1MPMKT3XMzjgg9r6pXBXKIQhbz7xlnScOVZwnaK14jX9DZTunA/exec` |
| **agent/** (pilot template, one per exec) | Sends mail from the exec's own Gmail | `1zWRwgF6iZqY-918UIGvVQ5evIVxHmB1d2QDPspwfoVrIUkzz7oaQUR35` | `https://script.google.com/macros/s/AKfycbxP0ae8lcMhVYJg4dp5VeSYZAr7_benBZ3zF4CTTFGTyZAA2RhkwD9u-9epCZpGmqkt/exec` |

Central Google Sheet (schema bootstrapped, all 9 tabs exist):
`https://docs.google.com/spreadsheets/d/1pw_BtBwaHOvAWIq66HvB81OfkMP_9rVRWK7Y3OiSjRc/edit`

`clasp` (Apps Script CLI) is installed as a local dev dependency and logged
in as `vyom.chopra@moveinsync.com`. To redeploy any project after a code
change: `./scripts/sync-shared.sh` from the repo root, then
`cd <project>/ && npx clasp push --force && npx clasp deploy --deploymentId <id> --description "..."`
— **always reuse the existing `--deploymentId`** for a given project so the
URL never changes (see README hard rule 7). Deployment IDs are the ones in
the table above (decoded from each URL).

---
## Working notes for the next assistant
- The user (Vyom) wants direct answers, and tests that fail on the old code. Pushing, deploying and anything outward-facing is confirmed first.
- Standing preferences from this session: confirm before merging, deploying or anything outward-facing (the user then says "merge and deploy" explicitly each time);
  explain in plain words, state what was and was not verified; do not probe the live relay with a malformed URL (the old relay crashes on it).
- Branch workflow so far: work on a branch, one commit, PR to `master`. Commit trailer used: `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- Before editing any `.gs` that exists under `shared/`, edit the `shared/` copy, never `admin/shared/` (generated).
- Useful pointers: `docs/SCHEMA.md` (tabs and columns), `docs/AUTO_FLOW.md` (the Send flow), `docs/TEST_PLAN.md` (manual checks), `docs/RELEASE_PROCESS.md`.

# Request → launch, step by step

"Launch" means **you press Send**. After that the campaign carries itself: each sender approves, a test goes
out, a few first emails go out, and the rest is released — only 9–5 India time on weekdays. That part is slow
on purpose (see the bottom of this page). The five minutes is **hands-on time**.

How these numbers were made: the click path below was run end to end in the local harness (real console page,
real server code, fake Sheet), which counted the actions. The seconds are **estimates for a person**, not
stopwatch readings from a real operator. Time the first real campaign and replace them.

## Operator mode — Vyom runs a request from Mimi

| # | Screen | What you do | Actions | Est. |
|---|---|---|---|---|
| 1 | New campaign → **Request** | Pick Mimi's request ("Use this request"). Name, subject, copy and preferred sender fill in. | 1 click | 10 s |
| 2 | **Audience** | Download Mimi's list from the link shown on the card, drop it on the box (or choose a saved list). Tick the sender(s). Read "555 of 600 can be emailed" and the finish estimate. | 1 drop, 1–2 ticks | 45 s |
| 3 | **Message** | Pick a starting point (or keep the request's copy), replace the `[[bracketed]]` bits, glance at the preview. | 1 click + typing | 60–90 s |
| 4 | **Checks** | Read one green line, or fix the red ones. 17 passing checks stay folded. | 1 click | 15 s |
| 5 | **Send** | Read the summary, press **Send for approval**. | 1 click | 10 s |

**About 2½–3 minutes** when the list and copy are ready; **about 4 minutes** if the copy needs real writing.
Hands-off after that: nothing to do unless Home shows a problem.

If the list needs address checking (Reoon key set and the list unchecked), add one click on **Check addresses**
in step 2 — a 600-person list takes a few minutes of waiting, not of effort.

### Why the files aren't pulled from the links
The request form's Drive links point at an `.xlsx` and an `.html`. Reading them from the console needs a new
Google permission (`drive.readonly`) that lets the console read *any* file the operator can see. That's a
decision for you, not something I should add quietly — see "Decisions" in the proposal. Until you say yes, the
card shows each link and the fallback is **download, then drop** (about 20 seconds, same import pipeline).

## Self-serve mode — Mimi runs her own

Same five steps; step 1 is skipped (no request), and she uploads her own list and picks a template.
Estimate: upload 30 s · template + edit 2 min · senders 10 s · checks 30 s · send 10 s ≈ **3½ minutes**.

**This is not switched on.** Every server function still requires the admin account (`requireAdmin_`), so
Mimi would be refused today. Turning it on needs the member/viewer roles (the old "Phase C"): server-side,
owner-scoped campaigns, no access to Admin. The screens already hide admin areas, but hiding is not the
boundary — the server is.

## Hands-on time vs. calendar time

| Moment | When |
|---|---|
| You press Send | t = 0 |
| Each sender approves | when they open their link (they are emailed straight away) |
| Test email, then first few real emails | within the next 5-minute advance tick after approval |
| Someone looks at the first emails and releases the rest | the **only** manual step after Send — Home asks for it |
| Everything sent | a few working days — each sender sends 10–20 a day while their account warms up, 9–5 IST |

The screen shows the finish date **before** you press Send ("About 6 working days, finishing around Thu 24 Dec"),
so nobody is surprised.

## Sample-state screenshots (Home)

In `docs/redesign-screens/` — taken from the harness with `?sample=<state>`:

| File | State |
|---|---|
| `home-empty.png` | First use — nothing sent yet |
| `home-healthy.png` | Three campaigns, nothing needs you |
| `home-midsend.png` | One campaign mid-send, replies/bounces "can't be seen yet" |
| `home-halted.png` | One campaign halted on 3.4% bounces (design only — see below) |
| `home-agentdead.png` | An exec's sending app has died, plus an overdue opt-out check |
| `home-big.png` | A 2,000-person list across five senders |

Two honest notes on these: (1) the halted state shows a measured 3.4% bounce rate and a "Clean & resume"
button; **neither exists on a live system yet** — bounces can't be seen without the Gmail API, and halting is
global, not per-campaign. The buttons show a "coming" message in sample mode. (2) Every sample number is made up
and the fixtures have exactly the same shape as the live Home model — a test fails if they drift apart.

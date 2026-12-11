# The automatic flow ("Send")

Choose senders, choose a saved list, write or load the content, press **Send**. From there the campaign
carries itself. Code: `admin/AutoCampaign.gs`. Screen: the **Send** tab (`admin/ui/Send.html`, `SendScript.html`).

## Stages

| Stage | Moves on when | Stops / waits when |
|---|---|---|
| **Approval** (`awaiting_approval`) | every sender in the pool has agreed (`shared/Approval.gs`) and their app has checked in recently | someone has not approved (their name is shown), or rejected (campaign halts) |
| **Test email** (`seeding`) | a test email from **each** sender reached `sent` | any test email failed → paused, alert |
| **First sends** (`canary_wait`) | the first five (at least one per sender) are `sent`, an hour has passed, and the health check passes | any failed → paused, alert; health check says a person is needed → waits, alert |
| **Sending** (`releasing` → `running`) | the rest are scheduled in one write, then the agents send | kill switch on → nothing moves |
| **Done** (`completed`) | no pending sends remain | — |

Sending itself is never done by the advancer. Each sender's own agent sends, inside 09:00–17:00 in the
sender's (or recipient's) time zone, weekdays, under that sender's daily cap (10 → 15 → 20), and re-checks the
kill switch on every message.

## Approval is per sender

A sender counts as approved when they can send right now **and** either hold a standing ("blanket")
approval, or approved this campaign themselves. One person approving never clears the others. The operator
who presses Send is counted as approving for **their own** mailbox only — that click is their consent.
New senders are emailed an invitation automatically; a sender who reviews each campaign is emailed a link
to their own page.

## The first-sends health check — read this

Bounces and replies are only visible with the Gmail API, which is off here (it needs an IT grant on the
Google Cloud project). So the check is honest about what it can see:

- **Signals available** → release if none of the first sends bounced.
- **Signals unavailable** → release automatically **only if** at least 95% of the list is verified safe (Reoon).
  Otherwise it **waits and says so** ("Needs a person…"), with a **Release the rest** button.

It never releases a list it cannot judge.

## Guardrails that always apply

- The kill switch stops every transition (and the agents).
- A paused or halted campaign hands out no jobs.
- Suppressed and opted-out addresses are re-checked at attach time and again at send time.
- The advancer runs as the console's owner on a 5-minute trigger and calls only internal (`_`) functions;
  who pressed Send is stored on the campaign (`auto_started_by`) because a trigger has no signed-in user.
- A cache lease stops two runs overlapping; transitions go through `transitionCampaign_`, and the
  release step is claimed (`releasing`) and idempotent (Queue writes skip existing ids).

## Stopping it

**Stop** on the campaign card (pauses it; queued sends wait), or the global kill switch.

# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/). Versions:
[Semantic-ish](https://semver.org) — a MAJOR bump is reserved for a change to
what the tool fundamentally does; MINOR is a new capability; PATCH is a fix
with no new surface. Given the pace of the pilot, MINOR has covered most of
what would strictly be PATCH elsewhere — precision can tighten post-pilot.

Every entry here should answer one question: **what changed for someone
using the console**, not what changed in the code. Implementation detail
belongs in the commit message and the file it touched, not here.

---

## [Unreleased]

## [0.26.0] — 2026-12-18

### Added
- **The open pixel is different in every email.** Its address, file type (GIF or PNG), size and tag change from mail
  to mail, and the pixel service answers with one of 36 different transparent images, so no fixed pattern repeats
  across your sends. Mail sent before this keeps counting opens at the old address.
- **"No open pixel on this first mail"** under New campaign → Advanced. Tick it when you will send follow-ups: the
  first cold mail goes plain, and the follow-ups count opens. It is off by default, so a single mail keeps counting
  opens. Opens are then not available to pick "opened / not opened" for that campaign's follow-ups.
- **Tracking steps aside by itself when it could hurt delivery.** A send goes without the pixel when the pixel
  service is not answering, and without the pixel and tracked links when the sender is in its first 7 days, when its
  recent bounce rate is above 2% (before the 3% pause), or when the tracking domain is on Spamhaus's blocklist.
  Sending itself never stops for any of these.
- **Two new alerts on Home:** "The open pixel is not answering" and "The tracking domain is on a blocklist". The
  blocklist check runs once a day once the free Spamhaus key is set (Script Property `SPAMHAUS_DQS_KEY` in the console
  project); without it the check is skipped.

## [0.25.2] — 2026-12-18

### Fixed
- **A sender is no longer paused for bounces that are not from a campaign.** Only a bounce of an email the tool sent
  counts toward the 3% limit, and an email that brings back two bounce notices counts once. Before, a bounce of a
  sender's own personal email (two notices for one message) paused a sender whose campaign had no bounce at all.

## [0.25.1] — 2026-12-17

### Fixed
- **Symbols no longer arrive as "?".** Any character outside plain English letters (· × • – ’, the non-breaking
  space) in a subject or an email reached the recipient as "?" when the sender's app sends through Gmail directly:
  "MoveInSync?s", "REUTERS ? 7 DEC", "4?", "?" bullets. Characters written as HTML codes (`&#8217;`) were unaffected,
  which is why some apostrophes survived. Every subject, HTML and plain-text part is now sent as UTF-8.
- **A tracked link no longer ends on "moveinsync.com refused to connect".** The click page moved only Google's inner
  frame, and moveinsync.com refuses to be shown inside a frame. It now opens the page in the whole tab, behind one
  "Continue to moveinsync.com" button (Google does not let the page move the tab without a click). Campaigns that
  leave "Count link clicks" off, the default, keep their links pointing straight at the site with no hop at all.
- **An email pulled from a Drive link is read as UTF-8**, so its symbols cannot break on the way in either.
- **A list now says why each person is left out.** Someone who replied to an earlier campaign is still kept out of
  later ones (only the reply's headers are seen, so "stop" and "interested" look the same). They used to be counted as
  "asked not to be emailed". The list, the Checks step and "Use this list" now say "replied to an earlier campaign",
  "asked not to be emailed" or "bounced before", each with its own count. An admin can still let a replier back in by
  deleting their row on the Suppression tab. Starting a campaign now also says who was left out and why.

## [0.25.0] — 2026-12-17

### Added
- **Sending hours per campaign (admins).** Under Advanced on the Message step, "Send from" and "Until" set the hours a
  campaign may send in, on working days, by the sender's or the recipient's clock. Left alone, it is 09:00–17:00 as
  before. The Send step shows the hours chosen.
- **"Minutes between emails" now does what it says.** Type 2 and each sender sends one email every 2 minutes (1 is the
  least). Before, any number under 4 was quietly held to 4. Left blank, emails are spread over the hours and never less
  than 4 minutes apart. Either way one email goes at a time, never a batch, and the sender's daily limit still applies.

### Fixed
- **A release can no longer shift the columns of rows already in the Sheet.** 0.24.0 added a column in the middle of the
  campaign table, and a live send failed with "The attachment is incomplete". A test now allows new columns only at the end.

## [0.24.1] — 2026-12-17 (deployed: gateway @43, agent @50, console @57)

### Fixed
- **A reply is counted even when it does not answer the campaign email itself.** A reply used to be matched to a person
  only when it answered the exact email the campaign sent them. A reply to the test copy of the campaign, a reply from a
  mail program that leaves that link out, or a new email written to the reply address was seen but counted against
  nobody. Such a reply is now matched by who it is from: the latest email that sender sent to that address.
- **Home no longer shows "0% replied" when nobody is looking at the inbox.** Replies and bounces are found by the
  sender's own app. When that app has stopped checking in, the Replies and Bounces tiles now say "Not up to date" (or
  "at least 2 of 6"), with whose inbox it is and when it was last checked, in place of a plain number.
- **A campaign started late in the day no longer puts two days of email on one day.** Started after about 16:40, the
  emails meant for today were moved to the next working day, on top of the ones already planned for that day (40 for
  one sender where the limit is 20). The whole plan now starts on the next working day and every later day moves with it.

## [0.24.0] — 2026-12-17 (deployed: gateway @42, agent @49, console @56)

### Added
- **An admin can send past two content rules, one campaign at a time.** On the Checks step, "The message has no opt-out
  line" and "Too many links for a first email" now carry a **Send anyway (admin)** button. It asks once, says what is being
  given up, and the line then moves to "Worth knowing" marked "allowed by an admin for this campaign", with an undo. Both
  rules still block everyone by default; a member never sees the button and cannot use it. No other rule can be waived.
  Who waived what is recorded with the campaign.

## [0.23.0] — 2026-12-17 (deployed: gateway @41, agent @48, console @55)

### Added
- **A campaign can carry one attached file.** On the message step of New campaign, under the email text: "Attachment".
  One file, up to 2 MB: PDF, Word, Excel, PowerPoint, PNG, JPG, TXT or CSV. Anything that can run code (programs, macro
  documents, web pages, zip files) is refused. The file goes with every email of the campaign, including the test email, so
  what is checked is what is sent. The Checks step says the file is there; the sender who approves the campaign sees its name
  and size; the campaign page shows it afterwards.
- If a sender's app cannot fetch the file, that email is marked failed and retried. It is never sent without the file.
- A campaign with no file is sent exactly as before.

## [0.22.1] — 2026-12-17 (deployed: gateway @40, agent @47, console @54)

### Changed
- **Address checking is held back.** The checking service (Reoon) was refusing every request, so nothing was being checked and
  lists were being marked with an error. Until it is fixed the tool acts as if there is no checking service: a list is never
  blocked for being unchecked, and nothing is sent to the service. Bounces are still watched after sending: the first five go
  out first, and a sender is paused if too many come back.
- **An admin can change how many emails a day one sender may send.** Admin → Health → "change daily limit" beside a sender.
  Any whole number from 1 to 200; leave it empty to go back to the normal ramp (10, then 15, then 20 a day). Only an admin can
  do it, and who changed what is recorded. It applies to campaigns started afterwards. A raised sender is still paced: at most
  three emails per check-in, with a pause between them.

## [0.22.0] — 2026-12-17

### Added
- **See who opened, clicked and replied, by name, and download it.** Open a campaign on the Campaigns screen: there is now a list of every
  person with sent / opened / clicked / replied, buttons to show only the openers, clickers, repliers, bounces or people who did nothing,
  and a Download button that saves the whole list as a spreadsheet file (yes/no columns first). Anyone can see this for their own
  campaign; before, it existed only on the admin "Old: Results" tab.
- **A Clicks tile** beside Opens, Replies and Bounces, on Home and on each campaign. It says "Not counted" when link-click counting was
  off for that campaign instead of showing a zero.
- **The test email and the first-five check can be skipped.** On the Send screen, under "More options", an admin can tick "Skip the test
  email and the first-5 check". Everyone is then scheduled as soon as the senders approve. Unticked, nothing changes. A campaign started
  by a member always gets both checks.

### Fixed
- **Emails no longer leave in a burst.** If a sender's app had been off, or the planned times were already in the past, every overdue
  email used to go out seconds apart the moment the app checked in (the first live test sent six in 19 seconds). Now each check-in
  (about every 5 minutes) is handed one email, and none if that sender's last one left under 4 minutes ago. A backlog drains steadily.
- **A column of your own (for example `{{city}}`) can be used in an email.** Before, the checks compared the email with a made-up
  person who had only a name, company and title, so any other column was refused as "a field this list doesn't have".
- **A blank cell is caught before Send.** The Checks step and the launch now look at every person on the list and say how many have
  nothing to fill in, for which tag, and who the first few are. Before, that person's email simply failed on the day it was due.
- **The results numbers no longer count the campaign's own test emails as delivered**, so Results and Home agree.

### Changed
- **The approval page now says what Google's screen says.** It used to say the tool "cannot read your inbox" and mention only sending. It now
  lists everything the permission screen covers (send as you, labels and filters, who an email is from and its subject, your email
  address, running in the background), and what the tool still cannot do. A check fails if a permission is added without words for it.
- **Outside test access is closed.** The Gmail test account can no longer approve or send, the sender app is back to company accounts
  only, and test emails no longer go to a personal Gmail inbox (they carry a real person's name and company). Any leftover row for an
  outside account is refused at the gateway even if the Sheet still shows it as active.
- **A bounce now pauses only the sender it happened to.** It used to switch off sending for everyone. The check also looks at the last
  7 days instead of "today", so a bounce that comes back the next morning counts, and one stray bounce no longer stops anything:
  it takes 2 bounces, 10 sends and over 3%. The paused sender shows on Home with a Resume button.
- **A bounced address is never emailed again**, by any campaign. Before, it only showed as "already emailed".
- **Anyone who replies is held out of later campaigns.** We cannot read a reply to tell "stop" from "interested", so every reply counts.
  To release someone, delete their row on the Suppression tab.
- **The Checks step warns when a sender's approved days end before their part of the list is done**, and Home shows a sender whose
  days have ended with emails still waiting.
- **Opens are counted through our own address.** The tracking image in new emails loads from `links.moveinsync.com` as a
  real image, so the Opens tile no longer says "counted via a Google address". Emails already sent are unaffected.
- **Senders are asked for one more permission: adding labels to their Gmail.** It is needed to sort replies, bounces and
  opt-outs, and cannot read emails. Existing senders open their `?repair=1` link once to allow it.
- **New senders are asked for less, and told what to expect.** The "see your personal info" permission is gone, as nothing
  used it, and the invite message now lists what Google's screen will ask for.

### Fixed
- **The restart link now checks in straight away.** It used to install the timer and leave the sender looking stuck (and the red alert up)
  until the timer next fired. It now also runs one check, which reports in and sends whatever is due, and says whether it worked.
- **A campaign started in the afternoon scheduled its first emails into the morning.** They showed as "more than an hour late" at once and all went out in one
  burst. Today's sends are now spread over what is left of today's window, or start the next business day.
- **Approving counted as the sender app checking in**, so a campaign sent its test email to an app that never ran. Only the app's own check-in counts now, and the
  campaign says "queued" and warns after 30 minutes if nothing happens.
- **The stuck-sender alert told the admin to use a restart link they were not given.** It now includes the sender's link to pass on.
- **The invite link asked for approval again every time it was opened.** After someone had approved, opening the same link showed the
  "Approve sending from your account?" question again, saying nothing had been authorized. It now says "You've already approved this",
  shows until when, and offers to stop it. A declined, stopped or ended request says so instead of asking.
- **A line break in a name or a CSV cell could add a hidden recipient.** A cell such as `Acme⏎Bcc: someone@else.com` merged into a subject
  became a real Bcc header. Every mail header is now flattened to one line.
- **Tracked links could be used to send people anywhere.** A link now forwards only for a real send, and only to a website that email links to.
- **One malformed web request could stop the open-tracking address from counting any opens.** It now answers with an error and carries on.
- **Bounces could show as 0% when nobody could see them.** Turning on the Gmail API was enough for the console to call
  bounces "measured", and an automatic campaign could release the rest of its list on "no bounces". Both now need a sender
  whose labels, filters and inbox check really work, and emails whose bounces can be matched to a person.
- **Reply and bounce tracking now sets itself up** for senders who approved before the Gmail API was on, and Diagnostics
  says what is missing.
- **One bounce could have been counted many times** once a sender had about 450 replies and bounces on record.

## [0.21.0] — 2026-12-15

### Fixed
- **Test emails showed "Sam" and all arrived at once.** A campaign's test emails now use the first real person's name,
  company and fields (still sent only to the seed inboxes) and are spaced 45-135 seconds apart per sender.
- **Emails looked like a newsletter.** The shell is now a plain left-aligned 14px message, not a centred 600px column.
- **Contact files that failed on the heading.** Title rows above the headings, semicolon/tab files and a single
  unlabelled email column are handled, the error names the headings found, and both upload boxes offer a sample template.

### Added
- **Self-serve member roles.** A member runs only their own campaigns; their campaigns always need each sender's own approval.
- **Drive pull-in.** A request's list and email are read straight from its Drive links (read-only, ids taken only from the request).
- Follow-up rules on the server (not yet reachable from any screen): see docs in admin/FollowUp.gs.

## [0.20.0] — 2026-12-11 — UI and workflow redesign

No sending rule changed. The first-5 release, 24-hour test send, preflight blocks, ramped caps, 9–5 weekday
window, 3% bounce halt, kill switch, permanent opt-outs and verify-before-send are all enforced exactly as
before, and the build now fails if any of those values moves.

### Changed
- **Five screens instead of eight tabs.** Home · New campaign · Campaigns · Lists, and one **Admin** entry that
  holds Alerts, Senders & access, Diagnostics, Settings & tools and the kill switch. The old Compose, Audience,
  Launch and Results tabs are still there under Admin until the new flow has proven itself.
- **Home answers "what needs me?"** One line of verdict, then only the problems, biggest first (people affected ×
  hours open, red problems weighted up), each with a fix button or an assignee and a date. Healthy campaigns
  fold away. Replies, bounces (against the 3% limit) and meetings show as **"can't see yet"** when they can't be
  measured — never as a reassuring 0.
- **New campaign is one guided flow:** Request → Audience → Message → Checks → Send. Plain-English checks,
  a simple editor with starting points (HTML, scheduling clock, gap and tracking live under Advanced),
  desktop/phone preview, and the finish date shown before you press Send. Drop a CSV or Excel file for the list.
- **The kill switch moved to Admin**, is labelled "Stop ALL sending for everyone", and needs STOP typed.

### Added
- **Problems have a life.** Alerts open, refresh, and close themselves when the cause clears; removed senders no
  longer raise them. Anyone can be assigned a problem with a date; it stays on Home, red when overdue. The
  requester is emailed when their campaign finishes or hits a problem.
- **Campaigns** screen with where each campaign is, who it's waiting on, reminders, "send the rest", stop, and a
  place to log meetings (the only source of that number).
- **Lists** screen: upload, summary, check addresses, remove, and paste opt-outs.
- **Sample data** (admin): six Home states — first use, healthy, mid-send, halted, dead agent, 2,000 people —
  clearly bannered, nothing clicked there changes anything.

### Not done yet
- Pulling the list and copy from the request form's Drive links (needs a Drive read permission — your call).
- Self-serve for Mimi and Swati (needs server-side member roles; today every function requires admin).
- Per-campaign bounce halting and the "Clean & resume" button. Replies and bounces stay invisible until the
  Gmail API is granted; follow-ups stay off for the same reason.

---

## [0.19.0] — 2026-12-11

### Added
- **The Send tab: sender → list → content → Send.** Choose who it goes from and
  a saved list, write or load the content, press Send. The campaign then
  carries itself: each sender is asked for their OK, a test email goes out from
  every sender, the first few real emails go out (at least one per sender), and —
  if they look healthy — the rest are scheduled and sent 09:00–17:00 India time,
  weekdays, within each sender's daily limit. The screen shows where each
  campaign is, what it is waiting for, and how long a list will take **before**
  you press Send. See `docs/AUTO_FLOW.md`.
- **Saved lists.** Upload a list once (Audience tab), reuse it on any campaign,
  with today's opt-outs applied each time and a warning if people were emailed
  by an earlier campaign. Common column names (Email, First Name, Company Name,
  Job Title) are understood.
- **Approval is per sender.** Before, one sender approving cleared a campaign
  for everyone in it. Now each sender's OK is their own.
- A **background step** advances campaigns every 5 minutes (installed the first
  time you press Send; there is a button under Operations).

### Changed
- **Big lists work.** Importing, verifying and scheduling a 1,500-person list
  used to need about 600 sheet operations per 300 people and would time out;
  it is now a handful of operations whatever the size, and safe to retry.
- The first few sends now include someone from **every** sender, not just
  whoever is first in the file.
- The console updates the Sheet's tabs and columns itself after each release.
- It never releases the rest of a list it cannot judge: with bounce detection
  off, release is automatic only for a list verified safe, otherwise it waits and
  shows a **Release the rest** button.

### Fixed
- Health monitoring could never install: the console was missing the
  permission to manage its own triggers. It now has it, so you will see one more
  Google consent prompt, for "manage this script's own triggers".

## [0.18.1] — 2026-12-11

### Fixed
- **Launching a campaign failed.** Starting the first-5 "canary" send stopped
  with "senderRow is not defined". This was introduced in 0.16.4 (Dec 4) and
  was live since then. No campaign had been launched in that time, so nothing
  was lost or half-sent.

### Changed
- The automated checks now run the launch path against a stand-in Sheet — the
  real code, not a pattern match — and check every file for names it uses but
  never defines. Both new checks fail on the 0.16.4 code and pass now. The
  earlier check only knew constants and helper functions, which is why it
  missed this.

## [0.18.0] — 2026-12-10

### Added
- **Start from a request.** Compose now opens with the campaign request form's
  answers. Pick one and it pre-fills the campaign name, the subject line if the
  requester wrote one, any copy they pasted, and the sender they asked for. It
  shows who asked, their goal, launch date and notes, and links to the contact
  list and email files they pointed at. Requests that already have a campaign
  say so, and LinkedIn-only requests are flagged. This only reads the form's
  response sheet — nothing is imported or sent from it.
- **Upload an HTML file** as the email body. A full HTML document from a design
  tool is reduced to its body, with scripts, frames, forms and event handlers
  removed. You are warned about what will not survive email: a `<style>` block,
  flex or grid layout, fixed widths over 600px, images, extra links, a missing
  unsubscribe line, and size close to Gmail's clipping point.

## [0.17.0] — 2026-12-10

### Added
- **Ask many people at once.** On the Access tab, paste a list (one person per
  line, optionally `email, days, reason`) and request approval from all of them
  in one go, emailing each their own link. Each person still decides for
  themselves, and the existing table shows who has approved. Up to 25 a time.
- **Per-campaign tracking choices.** "Count opens" (on) and "Count clicks"
  (off) on the Compose step. Clicks are off by default because rewriting links
  through an anonymous redirect can cost inbox placement, and placement is what
  open rate is made of. Existing campaigns keep opens on.
- **Check tracking** button (Operations tab): confirms the open pixel answers
  from where emails will point and says whether it serves a real image.
- **A tracking host you control.** `tracking-worker/` serves the pixel as a real
  GIF from your own subdomain and relays each open to the gateway. Off until
  `TRACKING_PIXEL_BASE` is set; see `tracking-worker/README.md`.
- **Starter templates** (personal note, short pitch with a button, event
  invite) and a **Desktop / Phone** preview toggle.
- **Preflight** now blocks any `[[fill-in]]` left in a template, and warns on a
  weak subject (long, exclamation mark, ALL CAPS, fake "Re:"), a missing
  preheader, a long body, and click tracking.
- Your Gmail account is now a seed mailbox, so test sends also show how Gmail
  renders them.

### Changed
- **Emails are laid out in a readable 600px column** (previously text ran the
  full window width), with larger type, an Outlook fallback and tighter
  paragraph spacing.
- Click tracking is off by default for new campaigns.

## [0.16.5] — 2026-12-04

### Added
- **Email the approval invite from the console.** After you create an approval
  request, "Email it to them" sends the invite to the person you asked, with
  you copied and replies going to you. Pending requests in the list also have
  an "email invite" button. It can only go to the person named on that
  request, only while the request is pending, and only once every ten
  minutes. The message comes from the console owner's address. The first time
  you open the console after this release, Google asks the owner to approve a
  send-only mail permission; it cannot read anything.

## [0.16.4] — 2026-12-04

Correctness and security release, found by a structural review of the whole
tool. No new features. (This file had stopped at 0.11.0; entries for
0.12–0.16.3 live in the git log.)

### Fixed
- **A sender's "show me each campaign first" queue could never load.** It
  referenced a setting that only the console knew about, so the page failed
  quietly and showed nothing to approve.
- **A sender's approval no longer survives an edit.** Previously you could
  have a campaign approved, change the wording, and still launch it on the old
  approval. Editing a draft now clears the approval.
- **Campaign previews can no longer act on the approver's behalf.** The preview
  of a campaign on the sender's approval page now runs in an isolated frame, so
  the campaign's own HTML cannot press Approve for them. The console preview is
  isolated the same way.
- **Row buttons in the console (copy link, stop, revoke) no longer break on a
  quote in an address.**
- **A message that was delivered could be sent a second time** if recording it
  failed. A delivered send is now remembered and only the recording is retried.
- **Messages that should not go out could block ones that should.** Suppressed
  recipients and halted campaigns used to use up a sender's daily allowance
  while sending nothing. They are now skipped first.
- **A halted, running or finished campaign can no longer be pulled back** to an
  earlier stage by confirming a seed send or relaunching it. Launch now needs
  the campaign to have passed preflight and its seed send.
- **Scheduling now respects a sender's approval window.** It used to schedule
  against a window that had already ended.
- **Health numbers no longer count test sends**, which were diluting reply and
  bounce rates.

### Changed
- One shared definition of "can this sender send right now", used everywhere.
- The automated checks now fail if any project uses a name it does not define,
  and ignore guards that only appear in a comment.


### Added
- **Request → approval access flow.** Instead of any current admin granting
  themselves or a colleague access with just a free-text note, you can now
  request console or sending access *from* a named person — a VP, say —
  and nothing is granted until they sign in themselves and approve it. They
  get their own minimal decision page, reachable without needing console
  access first; you get a live status list of what you've asked for and
  from whom. Reachable from the Access tab ("Request access from someone
  else") if you're already an admin, or directly at the console URL if
  you're not.

## [0.8.0] — 2026-08-13

### Added
- Reoon Email Verifier integration for pre-send list quality (syntax,
  disposable domains, role accounts, MX existence). **Off by default** —
  needs a Reoon API key in Script Properties to activate; see
  `docs/RELEASE_PROCESS.md` if you're the one configuring it.
- Audience tab: "Verify imported recipients" button, results by category,
  one-click removal of invalid/disposable addresses (from that campaign
  only — never a permanent suppression on its own).

## [0.7.0] — 2026-08-13

### Added
- **Access tab** — grant another `@moveinsync.com` colleague full console
  access for a set number of days, straight from the dashboard. No code
  change, no redeploy. Revoke takes effect on their next click, not their
  next login.

## [0.6.0] — 2026-08-13

### Changed
- Full visual redesign: light/dark aware, card-based layout, a "readiness
  rail" on the Launch tab that says *why* a step is blocked instead of just
  greying a button out.
- First page load now costs one round trip instead of three.
- A progress indicator now appears the instant any button is clicked,
  before the network request even starts.

### Fixed
- Three tabs (Audience, Health, Operations) were rendering unstyled after
  an earlier redesign pass — a class-naming mismatch, now consistent
  everywhere.

## [0.5.0] — 2026-08-12

### Added
- **Health tab** — live send/reply/bounce counts, per-sender daily cap
  usage, a campaign funnel table, recent failures, and the full audit trail,
  all from one refresh.
- **Operations tab** — the agent's diagnostic/onboarding/pause links, the
  system's current rules (send window, caps, poll interval), and a
  troubleshooting order.

## [0.4.0] — 2026-08-12

### Added
- Drag-and-drop CSV upload with a downloadable template and a preview
  before import.
- Preheader field (the grey inbox-preview line beside the subject).
- Explicit send-interval option — a fixed gap between messages, for
  controlled tests, alongside the default auto-spaced pacing.
- `{{{column}}}` — insert a CSV column's raw HTML, for content that's
  deliberately formatted, distinct from plain `{{column}}` which is always
  escaped.

### Fixed
- **Security:** merge values from an uploaded CSV were being inserted into
  outgoing HTML completely unescaped. A stray `<` (or worse) in any column
  would have corrupted the message or, in principle, injected markup into
  mail sent under an executive's name. Escaping is now the default;
  `{{{ }}}` is the explicit opt-in for raw HTML.
- Preview and test-send were hard-failing on every real campaign once the
  unsubscribe address became mandatory in the body — fixed before it
  reached anyone.

## [0.3.0] — 2026-08-12

### Fixed
- Test/seed sends were being queued but never actually delivered — the
  pre-launch render check silently did nothing.

## [0.2.0] — 2026-08-12

### Added
- A fallback send path that needs no special Google Cloud permission — see
  `docs/GCP_CONSTRAINT.md`. Sending, the actual point of the tool, works
  either way; only automatic reply-detection and one-click Gmail-filter
  setup depend on the permission that's currently unavailable.
- Manual reply/opt-out recording, to stand in for automatic detection.

## [0.1.0] — 2026-08-11 to 2026-08-12

### Added
- First working pilot: campaign builder, CSV recipient import, preflight
  checks, seeded test sends, canary launch (first 5, then the rest),
  per-sender daily send caps with a ramp-up schedule, a kill switch, and the
  underlying pull-based architecture where each sender's own Google account
  does the actual sending — the tool never holds their mailbox credentials.

---

## How to read this if you're new

Skim newest-to-oldest for *what exists today*, not history. If you only
want the current state of a feature, `docs/FAQ.md` and the Operations tab's
"Current rules" panel are more direct than reconstructing it from entries
here.

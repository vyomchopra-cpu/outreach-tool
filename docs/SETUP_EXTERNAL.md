# Three things only a person can set up — what, why, how

Each one unlocks something specific. In the order I would do them:

| # | Item | Who | Time | Unlocks |
|---|---|---|---|---|
| 1 | Reoon API key | you | 10 min | Auto-release of big lists (verified lists can go without a person pressing "Release the rest") and risky-address skipping |
| 2 | Gmail API grant | IT | days (waiting) | **Bounce detection** (so the 3% halt can actually fire), **reply detection** (so follow-ups are safe and reply rate is real), one-click unsubscribe headers |
| 3 | Run the tracking container and add `links.moveinsync.com` | IT / platform team (DIA) | same day once they have the image | Open tracking served from our own subdomain as a real image |

Send #2's message to IT today — it is the one that has to wait on someone else.

---

## 1. Reoon API key (email verification)

**What it is.** Reoon (reoon.com) checks whether an address is real before you email it. It is the only thing that lowers bounces *before* they happen.

**Do this**
1. Create an account at reoon.com and add credits. One credit is one address checked; a 1,500-person list uses about 1,500. *Check their pricing page — I have not quoted a price because I cannot see current ones.*
2. In their dashboard open the **API** section and copy the Email Verifier API key.
3. In the console: **Audience → Hard checks → Reoon API key**, paste, **Save key**. It is stored in the project's private Script Properties — never in the code or Sheet. **Do not paste it into chat or into a file.**
4. Test with a small list first: 10 addresses including 2 obviously fake ones. Press **Verify**; the fakes should come back `invalid`.

**Choosing the mode.** `REOON_MODE` in `shared/Config.gs` is `quick` (syntax, disposable domains, role addresses, mail server exists — cheap, fast) or `power` (also asks the mail server if the mailbox exists — slower and costs more credits, but catches many more bad addresses). For cold lists where staying under 3% bounces matters, `power` is the safer choice; ask me to change it once the key works.

**What changes.** With the key set and a list verified, the Send flow can release the rest of a campaign by itself when at least 95% of the list is verified safe. Without it, it always waits for a person.

---

## 2. Gmail API grant (IT)

**Status, 17 Dec 2026: the API is on.** Diagnostics lists labels and filters. The mail below is kept for the record; it left out one permission, `gmail.labels`, which is added to it now.

**What each sender does once, after the deploy:** open the agent link with `?repair=1` at the end, click **Allow the missing permission** if it is shown, then reload the page. It should say "Reply and bounce tracking is set up". Until a sender does this, the console shows their replies and bounces as "can't be seen yet", never as 0%.

> **Subject: Please enable the Gmail API on one Apps Script Cloud project (project 463752232913)**
>
> Hi,
>
> We run an internal outreach tool (Google Apps Script) in which each sender approves, from their own account, the tool sending as them. It currently cannot tell when a message bounces or when someone replies, because the Gmail API is not enabled on the project behind the script. That is a deliverability and compliance gap: it cannot stop a bad list at the 3% bounce limit, and it cannot see an opt-out reply.
>
> **The ask — either option:**
> **(a)** Enable the **Gmail API** on Google Cloud project **463752232913**
> (https://console.developers.google.com/apis/api/gmail.googleapis.com/overview?project=463752232913), **or**
> **(b)** Preferably: attach the script to a **standard Cloud project that IT owns** (Apps Script → Project Settings → Change project), enable the Gmail API there, and set the OAuth consent screen to **Internal**.
>
> I currently lack `resourcemanager.projects.get` on 463752232913, which is why I cannot enable it myself.
>
> **What the tool will do with it — metadata only, never message bodies:**
> - scope `gmail.metadata`: read message *headers* (From, To, Subject, Message-ID, In-Reply-To, labels) to spot bounces and replies;
> - scope `gmail.labels`: create three labels (Replies / Bounces / Unsubscribes) in the sender's own mailbox. It covers labels only, not messages;
> - scope `gmail.settings.basic`: create the three filters that sort mail into those labels;
> - sending stays on the existing send-only permission. `gmail.readonly`, `gmail.modify` and `https://mail.google.com/` are **not** requested and a test in our build fails if they are ever added.
>
> If Admin console → Security → API controls restricts third-party/internal app scopes, please allow the above for this app.
>
> Thanks — happy to walk through the consent screen with you.

**What changes after a sender is set up.** Labels and filters are created; bounce and reply signals start flowing; the bounce rule (pause that sender after repeated bounces) becomes real; the Send flow's first-sends check uses real bounces. A sender counts as "seeing bounces" only while the API answers, all three labels and filters exist, and their inbox was checked in the last hour. Emails sent before the API was on have no Message-ID on record, so campaigns made of them stay "can't be seen yet".

**One thing to know.** Until this is done, anyone who replies "stop" to an exec's email is **not** automatically suppressed by what they wrote. Once signals work, any reply holds that person out of later campaigns (the agent cannot read the reply); until then only the opt-out check does that.

---

## 3. Open tracking on `links.moveinsync.com` (a service in the internal-tools cluster)

**Why.** The gateway's own address is on `script.google.com`, which cannot serve a real image (the open is logged but the image is "broken") and shows an unbranded host. A small relay serves a real 1×1 GIF from our own subdomain and passes each open on to the gateway, so there is still one set of numbers.

**Why a subdomain of `moveinsync.com`.** The mail is sent from real `@moveinsync.com` mailboxes; a tracking host on the same domain matches the sender, which filters like. Do not use `go.` (Pardot), `track.` or `t.` (in use).

**Where it runs.** IT does not use Netlify, and the company DNS is on AWS Route 53. Services are onboarded through **DIA** (the "Do It All" Slack app, and the Service Onboarding page): DIA builds the service from a Bitbucket repository, then a lead approver and DevOps approve, and DIA sets up the cluster, ingress and DNS itself. The exact form values, the Bitbucket repository steps and the commands are in `tracking-relay/README.md`. (A trial copy still exists on Netlify as project `moveinsync-links`; it is not wired to anything and should be deleted once the real service is live.)

**INTERNAL, but public.** The target environment is **INTERNAL** (the internal-tools cluster), not PROD, with **Who Can Reach It = Public**. "Private" and "Behind Office Network" would both break it: the image is loaded by the recipient's mail app, which is on neither.

**Status, 17 Dec 2026.** The service runs in internal-tools at `mis-outreach-pixel.moveinsync.com`. `links.moveinsync.com` still goes to an earlier PROD copy. DevOps needs to: confirm the internal copy is public, point `links.moveinsync.com` at it, and retire the PROD copy after that is checked. DIA does not accept a new request for this, because the service is already running there.

**Then:** check `curl -sI "https://links.moveinsync.com/o.gif?px=00000000000000000000000000000000"` shows `200` and `content-type: image/gif`, and open `https://links.moveinsync.com/healthz` on a phone using mobile data (it must say `ok`; an office computer cannot prove the address is public). `TRACKING_PIXEL_BASE` in `shared/Config.gs` is already set to `https://links.moveinsync.com/o.gif`; run `bash scripts/deploy-all.sh`, then send a test campaign to your own inbox and check that the open shows on the Campaigns screen. Only mail sent afterwards uses the new address. To undo, set it back to empty and deploy again.

**What it cannot fix.** Apple Mail and Gmail can fetch the pixel without a person reading. Results already separates "likely human opens" for that reason; a click or a reply is the reliable signal.


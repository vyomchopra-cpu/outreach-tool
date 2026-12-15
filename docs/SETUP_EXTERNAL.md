# Three things only a person can set up — what, why, how

Each one unlocks something specific. In the order I would do them:

| # | Item | Who | Time | Unlocks |
|---|---|---|---|---|
| 1 | Reoon API key | you | 10 min | Auto-release of big lists (verified lists can go without a person pressing "Release the rest") and risky-address skipping |
| 2 | Gmail API grant | IT | days (waiting) | **Bounce detection** (so the 3% halt can actually fire), **reply detection** (so follow-ups are safe and reply rate is real), one-click unsubscribe headers |
| 3 | One DNS record: `links.moveinsync.com` | IT (about 5 minutes) | same day | Open tracking served from our own subdomain as a real image |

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

## 2. Gmail API grant (IT) — copy and send this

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
> - scope `gmail.settings.basic`: create three labels and filters (Replies / Bounces / Unsubscribes) in the sender's own mailbox;
> - sending stays on the existing send-only permission. `gmail.readonly`, `gmail.modify` and `https://mail.google.com/` are **not** requested and a test in our build fails if they are ever added.
>
> If Admin console → Security → API controls restricts third-party/internal app scopes, please allow the above for this app.
>
> Thanks — happy to walk through the consent screen with you.

**What changes after it is enabled.** Each sender's app reports `gmailApi: true` at its next check-in; labels and filters are created; bounce and reply signals start flowing; the 3% bounce halt becomes real; the Send flow's first-sends check uses real bounces; follow-up sequences can be turned on safely. Nothing for you to change in code.

**One thing to know.** Until this is done, anyone who replies "stop" to an exec's email is **not** automatically suppressed. Only the unsubscribe link (planned) and the opt-out check do that.

---

## 3. Open tracking on `links.moveinsync.com` (one DNS record from IT)

**Why.** Today the open pixel comes from `script.google.com`, which cannot serve a real image (the open is logged but the image is "broken") and shows an unbranded host. A small relay serves a real 1×1 GIF from our own subdomain and passes each open on to the gateway, so there is still one set of numbers.

**Why a subdomain of `moveinsync.com`, not a separate domain.** The mail is sent from real `@moveinsync.com` mailboxes. A tracking host on the same domain matches the sender, which filters like; an unrelated, unaged domain inside that mail looks like a mismatch. `links.` was checked and has no DNS record. Do not use `go.` (Pardot), `track.` or `t.` (in use).

**Why Netlify and not a Cloudflare Worker.** `moveinsync.com`'s DNS is on AWS Route 53. A Cloudflare Worker needs the domain's DNS on Cloudflare; Netlify only needs one CNAME from outside, then issues the HTTPS certificate itself.

**State.** The relay is deployed at `moveinsync-links.netlify.app` (Netlify project `moveinsync-links`, account `vyom.chopra@moveinsync.com`) and returns a real GIF today. `links.moveinsync.com` is already attached to that project.

**IT does one thing:** add a CNAME `links` → `moveinsync-links.netlify.app` (TTL 3600) in Route 53. No MX, SPF, DKIM or DMARC change. Netlify then issues the certificate on its own.

**Then:** check `curl -sI "https://links.moveinsync.com/o.gif?px=00000000000000000000000000000000"` shows `200` and `content-type: image/gif`; set `TRACKING_PIXEL_BASE = 'https://links.moveinsync.com/o.gif'` in `shared/Config.gs`, sync, and redeploy the agent. Only mail sent afterwards uses it. To undo, set it back to empty.

**Do not** point mail at the `netlify.app` address for real contacts: a shared hosting name inside mail from your main domain looks wrong to filters, and mail already sent keeps its address forever. Use it only to test on your own inboxes.

**Moving later** (for example to the company's AWS): deploy the same function there, have its certificate for `links.moveinsync.com` ready, then ask IT to change the one CNAME value. Mail already sent keeps working, because it uses the `links.` name.

**What it cannot fix.** Apple Mail and Gmail can fetch the pixel without a person reading. Results already separates "likely human opens" for that reason; a click or a reply is the reliable signal.


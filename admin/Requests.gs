/**
 * Campaign requests — the Google Form people fill in to ask for a campaign, and
 * the draft each one suggests.
 *
 * The console only READS the form's response sheet; it never writes back. A
 * request is a prompt for an operator, not an instruction: nothing here
 * creates a campaign, imports a contact or sends mail. It pre-fills the
 * composer and shows the links to the files the requester pointed at, and the
 * operator still uploads the CSV and HTML, saves, and goes through preflight,
 * seed send and launch like any other campaign.
 *
 * Contact lists and email copy arrive as Google Drive links. They are NOT
 * fetched here: reading arbitrary Drive files would need a broad Drive scope on
 * a console that runs as its owner, which is not worth it to save a download.
 */
const CAMPAIGN_REQUESTS_SHEET_ID = '1H8EMiTq_6nhrXI3aJ1juC_F7WsnyT77COof2jPrYu7s';
const CAMPAIGN_REQUESTS_TAB = 'Form Responses 1';
const CAMPAIGN_REQUESTS_SHOWN = 60;

/**
 * The form repeats some questions once per path ("Ideal launch date", "Sending
 * rules" appear three times), so a header name can occur more than once. Take
 * the first non-empty value for each name.
 */
function requestRowToObject_(headers, row) {
  const obj = {};
  headers.forEach(function (h, i) {
    const v = row[i];
    const empty = v === '' || v === null || v === undefined;
    if (!(h in obj) || (obj[h] === '' && !empty)) obj[h] = empty ? '' : v;
  });
  return obj;
}

function requestText_(v) {
  if (v instanceof Date) return v.toISOString();
  return String(v === null || v === undefined ? '' : v).trim();
}

/** Every URL in a block of text, de-duplicated, trailing punctuation removed. */
function extractUrls_(text) {
  const found = String(text || '').match(/https?:\/\/[^\s<>"')]+/g) || [];
  const seen = {};
  return found.map(function (u) { return u.replace(/[.,;]+$/, ''); })
    .filter(function (u) { if (seen[u]) return false; seen[u] = true; return true; });
}

/** "Subject Line: ..." at the start of a line, as people write it in the copy field. */
function extractSubject_(text) {
  const m = String(text || '').match(/^\s*subject(?:\s*line)?\s*:\s*(.+)$/im);
  return m ? m[1].trim() : '';
}

function escapeHtmlText_(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * The requester's own wording as a starting body, or '' when the field is only
 * a subject and a link (the common case: the copy lives in a Drive file).
 */
function copyToDraftBody_(copy) {
  const text = String(copy || '')
    .replace(/^\s*subject(?:\s*line)?\s*:.*$/im, '')
    .replace(/https?:\/\/[^\s<>"')]+/g, '')
    .trim();
  if (text.length < 25) return '';
  const paragraphs = text.split(/\n\s*\n/).map(function (p) {
    return '<p>' + escapeHtmlText_(p.trim()).replace(/\n/g, '<br>') + '</p>';
  }).join('\n');
  return '<p>Hi {{firstName}},</p>\n' + paragraphs + '\n'
    + '<p style="margin:28px 0 0;color:#8b949e;font-size:12px;line-height:1.5;">'
    + 'Not relevant? Reply, or write to {{unsubscribe}}, and I won\'t contact you again.<br>'
    + 'MoveInSync Technologies, Bengaluru, India</p>';
}

/** The onboarded sender the requester asked for, if their free text names one. */
function matchPreferredSender_(preferred, senders) {
  const want = String(preferred || '').toLowerCase().trim();
  if (!want) return '';
  const hit = senders.filter(function (s) {
    const email = String(s.email || '').toLowerCase();
    const local = email.split('@')[0];
    const name = String(s.display_name || '').toLowerCase();
    return want.indexOf(email) !== -1 || (local && want.indexOf(local) !== -1) || (name && want.indexOf(name) !== -1);
  })[0];
  return hit ? hit.email : '';
}

/** One response row -> what the console shows and pre-fills. Pure: takes already-read data. */
function normalizeRequest_(obj, senders) {
  const pick = function () {
    for (let i = 0; i < arguments.length; i++) {
      const v = requestText_(obj[arguments[i]]);
      if (v) return v;
    }
    return '';
  };
  const submitted = requestText_(obj['Timestamp']);
  const email = pick('Email Address');
  const channel = pick('Channel');
  const product = pick('Product / business line');
  const market = pick('Target market / geography');
  const goal = pick('What do you want this campaign to achieve?', 'What outcome do you want?', 'Describe the idea');
  const copy = pick('Email copy / HTML');
  const contactLinks = pick('Contact list link(s)', 'Account list link');
  const readiness = pick('Where are you at right now?');

  const nameParts = [product.replace(/\s*\(.*\)\s*$/, ''), market].filter(Boolean);
  const campaignName = (nameParts.join(' — ') || 'Campaign request') + (goal ? ' — ' + goal.slice(0, 40) : '');

  return {
    ref: submitted + '|' + email.toLowerCase(),
    submittedAt: submitted,
    requesterName: pick('Your name'),
    requesterEmail: email,
    team: pick('Your team'),
    product: product,
    channel: channel,
    emailChannel: /email/i.test(channel) || /both/i.test(channel),
    market: market,
    goal: goal,
    readiness: readiness,
    ready: /everything ready/i.test(readiness),
    preferredSender: pick('Preferred sender (optional)'),
    launchDate: pick('Ideal launch date (optional)'),
    notes: pick('Anything else we should know? (optional)', 'Anything we should avoid or know about these accounts? (optional)'),
    contactLinks: extractUrls_(contactLinks),
    copyLinks: extractUrls_(copy),
    draft: {
      name: campaignName,
      subject: extractSubject_(copy),
      body: copyToDraftBody_(copy),
      sender: matchPreferredSender_(pick('Preferred sender (optional)'), senders),
    },
  };
}

/**
 * The requests, newest first, each marked if a campaign has already been
 * started from it (Campaigns.request_ref).
 */
function listCampaignRequests() {
  const actor = requireMember_();
  const mineOnly = callerRole_() !== 'admin';
  const used = {};
  readRows_('Campaigns').forEach(function (c) { if (c.request_ref) used[c.request_ref] = c.id; });

  return campaignRequests_()
    .filter(function (r) { return !mineOnly || String(r.requesterEmail).toLowerCase() === actor; }) // a member sees only their own requests
    .slice(0, CAMPAIGN_REQUESTS_SHOWN)
    .map(function (r) { r.campaignId = used[r.ref] || ''; return r; });
}

/** Every request on the form's response sheet, newest first. No access check: callers scope it (see listCampaignRequests, admin/Drive.gs). */
function campaignRequests_() {
  const tab = readExternalTab_(CAMPAIGN_REQUESTS_SHEET_ID, CAMPAIGN_REQUESTS_TAB);
  const senders = readRows_('Senders');
  return tab.rows
    .filter(function (r) { return r.some(function (cell) { return cell !== '' && cell !== null; }); })
    .map(function (r) { return normalizeRequest_(requestRowToObject_(tab.headers, r), senders); })
    .filter(function (r) { return r.submittedAt && r.requesterEmail; })
    .reverse();
}

/** Maximum size of an uploaded HTML file the console will take — past Gmail's clip point it is useless anyway. */
const HTML_UPLOAD_MAX_BYTES = 400000;

/**
 * Cleans an uploaded HTML file into a composer-ready fragment (see
 * shared/HtmlImport.gs). Returns the fragment and any warnings; does not save
 * anything.
 */
function importHtmlUpload(html) {
  requireMember_();
  const text = String(html == null ? '' : html);
  if (!text.trim()) throw new Error('That file is empty');
  if (text.length > HTML_UPLOAD_MAX_BYTES) {
    throw new Error('That file is ' + Math.round(text.length / 1000) + ' KB — over the ' + Math.round(HTML_UPLOAD_MAX_BYTES / 1000)
      + ' KB limit. Gmail clips mail at about 102 KB, so trim it first.');
  }
  return importEmailHtml_(text);
}

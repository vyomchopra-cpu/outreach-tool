/**
 * Serves the REAL admin console page and routes every google.script.run call into the
 * REAL admin server code, running on the in-memory Sheet (test/lib/fakeApps.mjs). Lets
 * a person — or a browser-driving agent — click through the actual screens without
 * deploying anything, and see the result of each click in the same Sheet.
 *
 *   node test/ui-harness/server.mjs            (then open http://localhost:8765)
 *
 * It is a harness, not a mock: nothing here re-implements server behaviour. What it
 * fakes is only the outside world — the Sheet, mail, the clock the agents keep — plus a
 * few /sim/... buttons that do what a sender's agent would do (mark the test emails
 * sent, mark the first sends sent) so the automatic flow can be watched end to end.
 *
 * All data is synthetic. Nothing leaves this machine.
 */
import http from 'http';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { createFakeApps } from '../lib/fakeApps.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
process.chdir(ROOT);
const PORT = Number(process.env.PORT || 8765);
const ADMIN = 'vyom.chopra@moveinsync.com';

const app = createFakeApps({ user: ADMIN });
app.bootstrap();

// ── synthetic world ──────────────────────────────────────────
const sender = (email, name, extra = {}) => ({ email, display_name: name, status: 'active',
  ramp_start_date: new Date(Date.now() - 30 * 864e5), timezone: 'Asia/Kolkata', last_heartbeat: new Date(),
  sends_expire_at: new Date(Date.now() + 14 * 864e5), capabilities: { signals: false }, ...extra });
app.insert('Senders', [sender(ADMIN, 'Vyom Chopra'), sender('asha.rao@moveinsync.com', 'Asha Rao'), sender('dev.menon@moveinsync.com', 'Dev Menon')]);
app.insert('Delegations', [
  { id: 'dg1', requested_by: ADMIN, delegator_email: ADMIN, status: 'approved', approval_mode: 'blanket', days_requested: 14, days_approved: 14 },
  { id: 'dg2', requested_by: ADMIN, delegator_email: 'asha.rao@moveinsync.com', status: 'approved', approval_mode: 'blanket', days_requested: 14, days_approved: 14 },
  { id: 'dg3', requested_by: ADMIN, delegator_email: 'dev.menon@moveinsync.com', status: 'approved', approval_mode: 'per_campaign', days_requested: 14, days_approved: 14 },
]);
const csv = 'Email,First Name,Company Name,Job Title\n' + Array.from({ length: 240 }, (_, i) =>
  `person${i}@example.com,Person${i},Company ${i % 40},Head of Operations`).join('\n');
app.call('createListFromCsv', 'India enterprise — Q1', csv, 'india-q1.csv');
app.tables.set('Form Responses 1', [
  ['Timestamp', 'Email Address', 'Your name', 'Your team', 'Product / business line', 'Channel', 'Target market / geography',
    'What do you want this campaign to achieve?', 'Where are you at right now?', 'Contact list link(s)', 'Email copy / HTML',
    'Preferred sender (optional)', 'Ideal launch date (optional)', 'Anything else we should know? (optional)'],
  ['12/01/2026 11:00:00', 'alex.example@moveinsync.com', 'Alex Example', 'Marketing', 'MoveInSync (MIS)', 'Email', 'India - Cold & TAM',
    'Reactivation - 240 contacts', 'I have everything ready (contacts + messaging)', 'https://drive.google.com/open?id=EXAMPLE',
    'Subject Line: A faster commute for your enterprise\n\nhttps://drive.google.com/file/d/EXAMPLE/view', 'Asha Rao', '12/15/2026', 'Please send before noon.'],
]);

// ── the page ─────────────────────────────────────────────────
const STUB = `<script>
  // google.script.run -> POST /rpc, with the withSuccessHandler / withFailureHandler chain Apps Script offers.
  window.google = { script: { run: (function make(ok, bad) {
    return new Proxy({}, { get: function (_, name) {
      if (name === 'withSuccessHandler') return function (h) { return make(h, bad); };
      if (name === 'withFailureHandler') return function (h) { return make(ok, h); };
      return function () {
        const args = Array.prototype.slice.call(arguments);
        fetch('/rpc', { method: 'POST', body: JSON.stringify({ fn: name, args: args }) })
          .then(function (r) { return r.json(); })
          .then(function (r) {
            if (r.error) { (bad || function (e) { console.error(e.message); })({ message: r.error }); }
            else if (ok) { ok(r.result); }
          });
      };
    } });
  })() } };
</script>`;

function page(sample) {
  const ui = (n) => readFileSync(`admin/ui/${n}.html`, 'utf8');
  let html = ui('Index')
    .replace(/<\?!= include_\('ui\/(\w+)'\) \?>/g, (_, n) => ui(n))
    .replace('<?= adminEmail ?>', ADMIN);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<title>MIS Outreach (harness)</title></head><body>${STUB}${html}`
    // ?sample=<state> opens straight into that sample state (used to take the screenshots in docs/redesign-screens)
    + (sample ? `<script>window.addEventListener('load', function () { setTimeout(function () { window.setSample(true, ${JSON.stringify(sample)}); }, 600); });</script>` : '')
    + `</body></html>`;
}

// ── what a sender's agent would do ───────────────────────────
function simulate(action) {
  const rows = app.rows('Queue');
  const mark = (list) => list.forEach((q) => app.call('updateRow_', 'Queue', q.id, { status: 'sent', sent_at: new Date() }));
  if (action === 'seeds-sent') mark(rows.filter((q) => String(q.recipient_id).startsWith('seed:') && q.status === 'pending'));
  else if (action === 'first-sends-sent') mark(rows.filter((q) => !String(q.recipient_id).startsWith('seed:') && q.status === 'pending'));
  else if (action === 'all-sent') mark(rows.filter((q) => q.status === 'pending'));
  else if (action === 'engage') {
    // what recipients would do: a few open, one clicks, one replies — so the per-person results have something to show
    const sent = rows.filter((q) => !String(q.recipient_id).startsWith('seed:') && q.status === 'sent').slice(0, 6);
    const ev = (q, kind, machine, url) => ({ ts: new Date(), kind, campaign_id: q.campaign_id, recipient_id: q.recipient_id, sender_email: q.sender_email, url: url || '', user_agent: 'sim', machine_suspected: !!machine });
    app.insert('Tracking', sent.slice(0, 4).map((q, i) => ev(q, 'open', i === 3)).concat(sent.slice(0, 1).map((q) => ev(q, 'click', false, 'https://moveinsync.com'))));
    if (sent[1]) {
      app.call('updateRow_', 'Recipients', sent[1].recipient_id, { status: 'replied' });
      app.insert('Signals', [{ ts: new Date(), sender_email: sent[1].sender_email, kind: 'reply', gmail_message_id: 'sim', in_reply_to: '<sim>', from_header: 'sim', matched_recipient_id: sent[1].recipient_id }]);
    }
  } else if (action === 'verify-all') {
    const patches = {}; app.rows('Recipients').forEach((r) => { patches[r.id] = { verify_status: 'safe' }; });
    app.call('withLock_', () => app.call('updateRows_', 'Recipients', patches));
  } else if (action === 'approve') {
    const c = app.rows('Campaigns').filter((x) => x.auto_mode).pop();
    if (c) c.sender_pool.split(',').forEach((e) => app.call('recordCampaignApproval_', c.id, e, 'approved', e));
  } else if (action.startsWith('advance')) {
    const minutes = Number(action.split('-')[1] || 0);
    const out = app.rows('Campaigns').filter((c) => c.auto_mode).map((c) => app.call('advanceCampaign_', c, new Date(Date.now() + minutes * 60000), false));
    return out.join('; ');
  } else return 'unknown action';
  return 'ok';
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page(/^\w+$/.test(url.searchParams.get('sample') || '') ? url.searchParams.get('sample') : '')); }
  if (req.method === 'GET' && url.pathname.startsWith('/sim/')) {
    res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(String(simulate(url.pathname.slice(5))));
  }
  if (req.method === 'POST' && url.pathname === '/rpc') {
    let body = ''; req.on('data', (d) => { body += d; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      try {
        const { fn, args } = JSON.parse(body);
        const result = app.call(fn, ...(args || []));   // exactly once
        res.end(JSON.stringify({ result: result === undefined ? null : result }));
      } catch (e) { res.end(JSON.stringify({ error: String(e.message || e) })); }
    });
    return;
  }
  res.writeHead(404); res.end('not found');
}).listen(PORT, () => console.log(`harness on http://localhost:${PORT}  (admin: ${ADMIN})`));

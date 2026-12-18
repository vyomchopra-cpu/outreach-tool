#!/usr/bin/env node
/**
 * Run before every release. No exceptions — same rule as gmail-rewriter.
 * Skeleton: each check below is a stub until its Stage (see docs/BUILD_ORDER.md)
 * is implemented. A stub reports SKIP, not PASS — never fake a pass.
 */

process.env.TZ = 'Asia/Kolkata'; // the Apps Script projects run in India time; date tests must not depend on the machine's zone

let pass = 0, fail = 0, skip = 0;

const pendingChecks = []; // async checks are awaited before the summary, so an async check can never pass by not running
function check(name, fn) {
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      pendingChecks.push(result.then(() => { console.log(`PASS  ${name}`); pass++; }, (e) => { console.log(`FAIL  ${name} — ${e.message}`); fail++; }));
      return;
    }
    if (result === 'SKIP') { console.log(`SKIP  ${name}`); skip++; return; }
    console.log(`PASS  ${name}`);
    pass++;
  } catch (e) {
    console.log(`FAIL  ${name} — ${e.message}`);
    fail++;
  }
}

// --- Hard-rule checks (grep-based, run against agent/ and admin/ source) ---
import { readFileSync, readdirSync } from 'fs';
import vm from 'vm';
import { Linter } from 'eslint';
import { createFakeApps } from './lib/fakeApps.mjs';

function allSource(dir) {
  return readdirSync(dir).filter(f => f.endsWith('.gs') || f.endsWith('.json'))
    .map(f => readFileSync(`${dir}/${f}`, 'utf8')).join('\n');
}

// Strips block and line comments so grep-style checks match code, not prose that happens to name a forbidden symbol.
function stripComments_(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

/**
 * .gs files are plain top-level-function scripts, not ES modules — there is
 * nothing to import. This loads shared/MergeEngine.gs + shared/Renderer.gs
 * into a sandboxed VM context, stubbing the one Apps-Script-only global they
 * touch (Utilities.newBlob, for byte-length), so the actual merge/render
 * logic gets exercised here instead of merely asserted correct by inspection.
 */
function loadSharedRenderer_() {
  const ctx = {
    Utilities: {
      newBlob: (str) => ({ getBytes: () => Buffer.from(str, 'utf8') }),
    },
  };
  vm.createContext(ctx);
  const src = ['shared/MergeEngine.gs', 'shared/Renderer.gs']
    .map(f => readFileSync(f, 'utf8')).join('\n');
  vm.runInContext(src, ctx);
  return ctx;
}

check('agent/ never references GmailApp or the full mail.google.com scope', () => {
  // The rule is, and always was, about SCOPE, not about which class is used:
  // never acquire the ability to read the exec's mail. GmailApp silently pulls
  // https://mail.google.com/ (read, compose, send, permanently delete), which
  // is why it is banned outright.
  //
  // MailApp is deliberately NOT banned — it uses script.send_mail, which is
  // strictly send-only and cannot read, list, or search a single message. It
  // is the fallback transport (agent/Transport.gs) precisely because it needs
  // no Google Cloud project, and it satisfies the promise to the exec at least
  // as strongly as gmail.send does. See README hard rule 1.
  const src = stripComments_(allSource('agent'));
  if (/\bGmailApp\b/.test(src)) throw new Error('GmailApp referenced — pulls the full mail.google.com scope');
  if (/mail\.google\.com/.test(src)) throw new Error('the full mail.google.com scope appears in agent/');
});

check('MailApp use is backed by the send-only script.send_mail scope in the manifest', () => {
  const src = stripComments_(allSource('agent'));
  if (!/\bMailApp\b/.test(src)) return; // not used, nothing to back
  const scopes = JSON.parse(readFileSync('agent/appsscript.json', 'utf8')).oauthScopes;
  if (!scopes.includes('https://www.googleapis.com/auth/script.send_mail'))
    throw new Error('agent/ calls MailApp but script.send_mail is not declared — the consent screen would not match the code');
});

check('both transports exist and neither can read mail', () => {
  const src = readFileSync('agent/Transport.gs', 'utf8');
  if (!/function sendViaMailApp_/.test(src)) throw new Error('no MailApp fallback transport — a GCP outage/permission gap would block all sending');
  if (!/sendMail_\(/.test(src)) throw new Error('no Gmail REST transport');
  // Whichever path runs, the plain-text alternative is mandatory (hard rule 5).
  if (!/Refusing to send/.test(src)) throw new Error('MailApp path does not enforce a plain-text alternative part');
});

check('callCentral_ retries transport failures but never a structured rejection', () => {
  const src = readFileSync('agent/CentralClient.gs', 'utf8');
  if (!/attempt\s*<=\s*maxAttempts|attempt\s*<\s*3|attempt\s*<=\s*3/.test(src))
    throw new Error('no retry loop — the 302 -> googleusercontent hop intermittently 404s');
  // An unparseable body does not prove the call did not happen, so actions that
  // are not idempotent must get exactly one try or a retry double-applies them.
  const nonIdem = src.match(/NON_IDEMPOTENT_ACTIONS_\s*=\s*\[([^\]]*)\]/);
  if (!nonIdem || !/reportFailed/.test(nonIdem[1]) || !/reportSignals/.test(nonIdem[1]))
    throw new Error('reportFailed and reportSignals must be listed as non-idempotent (single attempt)');
  // A structured ok:false must return immediately; retrying a business
  // rejection would turn one "Unknown sender" into three.
  const raw = src.match(/function callCentralRaw_[\s\S]*?\n\}/);
  if (!raw) throw new Error('callCentralRaw_ not found');
  if (/!body\.ok[\s\S]{0,80}(continue|retry)/.test(raw[0]))
    throw new Error('callCentralRaw_ appears to retry structured rejections');
});

check('every render_/applyMerge_ call site supplies send-time extras', () => {
  // {{unsubscribe}} is a blocking preflight requirement, so it appears in every
  // real campaign body. A call site that forgets extras therefore hard-fails on
  // every real campaign — which is exactly how preview and seed send silently
  // broke once already. Cheap to pin, expensive to rediscover by hand.
  const files = ['admin/Campaign.gs', 'admin/Preflight.gs', 'agent/Sender.gs', 'agent/Web.gs'];
  const offenders = [];
  files.forEach(function (f) {
    stripComments_(readFileSync(f, 'utf8')).split('\n').forEach(function (line, i) {
      // Two-argument render_(a, b) or single-argument mergeDataForRecipient_(a).
      if (/\brender_\([^)]*,[^,)]*\)/.test(line) && !/render_\([^)]*,[^,)]*,/.test(line)) {
        offenders.push(f + ':' + (i + 1) + ' render_ without extras');
      }
      if (/\bmergeDataForRecipient_\([^,)]*\)/.test(line)) {
        offenders.push(f + ':' + (i + 1) + ' mergeDataForRecipient_ without extras');
      }
    });
  });
  if (offenders.length) throw new Error(offenders.join('; '));
});

check('package.json and AGENT_VERSION are the same version (see docs/RELEASE_PROCESS.md)', () => {
  const pkgVersion = JSON.parse(readFileSync('package.json', 'utf8')).version;
  const m = readFileSync('shared/Config.gs', 'utf8').match(/AGENT_VERSION\s*=\s*'([^']+)'/);
  if (!m) throw new Error('AGENT_VERSION not found in shared/Config.gs');
  if (pkgVersion !== m[1])
    throw new Error(`package.json is ${pkgVersion} but AGENT_VERSION is ${m[1]} — bump both together on every release`);
});

check('REOON_API_KEY is never a real key in shared/Config.gs — it must stay empty', () => {
  const src = readFileSync('shared/Config.gs', 'utf8');
  const m = src.match(/const REOON_API_KEY\s*=\s*'([^']*)'/);
  if (!m) throw new Error('REOON_API_KEY declaration not found');
  if (m[1] !== '') throw new Error('REOON_API_KEY is non-empty in a file that gets committed to git — move it to a Script Property instead');
});

check('setReoonApiKey never logs the raw key value, only its length', () => {
  const src = readFileSync('admin/EmailVerify.gs', 'utf8');
  const fn = src.match(/function setReoonApiKey[\s\S]*?\n\}/);
  if (!fn) throw new Error('setReoonApiKey not found');
  if (/logEvent_\([^)]*clean/.test(fn[0]) && !/keyLength/.test(fn[0]))
    throw new Error('the raw key may be reaching the audit log');
  if (!/keyLength/.test(fn[0])) throw new Error('no audit trail at all for a key rotation — should log the action, just never the value');
});

check('Reoon key is read from Script Properties, and verification is a no-op without one configured', () => {
  const src = readFileSync('admin/EmailVerify.gs', 'utf8');
  if (!/PropertiesService\.getScriptProperties\(\)\.getProperty\('REOON_API_KEY'\)/.test(src))
    throw new Error('reoonApiKey_ does not check Script Properties — a key could only ever come from the committed constant');
  if (!/if \(!apiKey\) throw/.test(src)) throw new Error('verifyRecipientsWithReoon does not fail clearly when unconfigured');
});

check('removing unverifiable recipients never touches the permanent Suppression list', () => {
  const src = readFileSync('admin/EmailVerify.gs', 'utf8');
  const fn = src.match(/function removeUnverifiable[\s\S]*?\n\}/);
  if (!fn) throw new Error('removeUnverifiable not found');
  if (/addSuppression_/.test(fn[0]))
    throw new Error('removeUnverifiable calls addSuppression_ — a bad address on ONE list must not imply a permanent, global, cross-campaign suppression');
});

check('access grants are domain-restricted and checked for revocation + expiry', () => {
  const src = readFileSync('admin/Access.gs', 'utf8');
  if (!/endsWith\('@' \+ REPLY_TO_DOMAIN\)/.test(src)) throw new Error('grantAccess does not enforce the internal-domain restriction');
  if (!/revoked/.test(src) || !/expires_at/.test(src)) throw new Error('isAccessGrantValid_ does not check both revoked and expiry');
});

check('roles: roleOf_ checks the permanent allowlist and time-boxed grants, and isAuthorizedAdmin_ means role admin', () => {
  const src = readFileSync('admin/Code.gs', 'utf8');
  const fn = src.match(/function roleOf_[\s\S]*?\n\}/);
  if (!fn) throw new Error('roleOf_ not found');
  if (!/ADMIN_ALLOWLIST/.test(fn[0])) throw new Error('permanent allowlist path missing');
  if (!/isAccessGrantValid_/.test(fn[0])) throw new Error('time-boxed grant path missing — access grants would silently do nothing');
  const adm = src.match(/function isAuthorizedAdmin_[\s\S]*?\n\}/);
  if (!adm || !/roleOf_\(email\) === 'admin'/.test(adm[0])) throw new Error('isAuthorizedAdmin_ must mean role === admin, or a member would pass every admin check');
});

check('time-boxed sending access is admin-controlled, never self-declared by the registering agent', () => {
  const src = readFileSync('gateway/AgentApi.gs', 'utf8');
  const sig = src.match(/function registerSender\(([^)]*)\)/);
  if (!sig) throw new Error('registerSender not found');
  if (/days|expir/i.test(sig[1]))
    throw new Error('registerSender\'s parameter list appears to accept a self-declared expiry — gateway/ is ANYONE_ANONYMOUS, so that would let anyone grant themselves an arbitrary sending window. Params: ' + sig[1]);
  // behaviour, not wording: a lapsed grant gets no work and is told so
  const gw = createFakeApps({ project: 'gateway' }); gw.bootstrap();
  const hash = gw.call('sha256Hex_', 'k');
  const row = (email, extra) => ({ email, display_name: 'x', status: 'active', secret_hash: hash, timezone: 'Asia/Kolkata', ramp_start_date: new Date(Date.now() - 30 * 864e5), last_heartbeat: new Date(), sends_expire_at: '', ...extra });
  gw.insert('Senders', [row('lapsed@moveinsync.com', { sends_expire_at: new Date(Date.now() - 3600e3) }), row('live@moveinsync.com', { sends_expire_at: new Date(Date.now() + 864e5) })]);
  if (gw.call('heartbeat', 'lapsed@moveinsync.com', 'k', 'v', {}).status !== 'expired') throw new Error('heartbeat does not derive expired status for the agent to see');
  if (gw.call('heartbeat', 'live@moveinsync.com', 'k', 'v', {}).status !== 'active') throw new Error('a sender inside its window is not told it is active');
  if (gw.call('pollDueJobs', 'lapsed@moveinsync.com', 'k').length !== 0) throw new Error('pollDueJobs hands work to a lapsed grant — it would keep sending');
});

// ── The delegation invariant ────────────────────────────────────────────
// The tool exists so an operator can send as a senior exec without holding
// that exec's credentials. Every check below defends one property of that:
// the exec, and only the exec, decides whether and for how long. An earlier
// build let an admin type someone else's window into a form, which inverted
// the whole premise — these exist so that cannot come back by accident.

check('no admin-side code can set or extend how long someone else\'s name may be used', () => {
  const adminSrc = readdirSync('admin').filter(f => f.endsWith('.gs'))
    .map(f => `/* FILE:${f} */\n` + readFileSync(`admin/${f}`, 'utf8')).join('\n');
  // revokeDelegation legitimately writes sends_expire_at — but only ever to
  // new Date(0), i.e. the past. Anything computing a FUTURE expiry admin-side
  // would be an operator granting themselves time, which is the whole bug.
  const futureExpiry = /sends_expire_at:\s*(?!new Date\(0\))(?!''\s*[,}])[^,\n]*(?:Date\.now\(\)|expiresAt|\+\s*n\b)/;
  if (futureExpiry.test(adminSrc))
    throw new Error('admin/ computes a future sends_expire_at — only the delegator\'s own approval (gateway approveDelegation) may do that');
  if (/function setSenderExpiry\b/.test(adminSrc))
    throw new Error('setSenderExpiry is back: an operator must never be able to type in someone else\'s window');
});

check('approveDelegation records the delegator themselves as the grantor, never the requester', () => {
  const src = readFileSync('gateway/AgentApi.gs', 'utf8');
  const fn = src.match(/function approveDelegation[\s\S]*?\n\}/);
  if (!fn) throw new Error('approveDelegation not found');
  if (!/sends_granted_by:\s*email/.test(fn[0]))
    throw new Error('sends_granted_by is not set to the delegator\'s own email — the audit trail would credit the wrong person for the decision');
  if (/sends_granted_by:\s*(row\.requested_by|requestedBy)/.test(fn[0]))
    throw new Error('sends_granted_by is set to the REQUESTER — that is precisely the inversion this tool exists to prevent');
});

check('a delegation can only be decided once', () => {
  // Single-use is enforced by the status guard, not by destroying the token.
  // Overwriting it made "already approved" indistinguishable from "never
  // existed", so a mistyped link and a spent one produced identical advice.
  const src = readFileSync('gateway/AgentApi.gs', 'utf8');
  ['approveDelegation', 'denyDelegation'].forEach(name => {
    const fn = src.match(new RegExp('function ' + name + '[\\s\\S]*?\\n\\}'));
    if (!fn) throw new Error(name + ' not found');
    if (!/status !== 'pending'/.test(fn[0]))
      throw new Error(name + ' does not re-check status, so a stale tab or double-click could decide an already-decided request');
    if (!/updateRow_\('Delegations'/.test(fn[0]))
      throw new Error(name + ' never moves the row off "pending", so the guard above could never fire');
  });
});

check('a delegation can only be decided by the person it was addressed to', () => {
  const src = readFileSync('gateway/AgentApi.gs', 'utf8');
  const guard = src.match(/function requireDelegator_[\s\S]*?\n\}/);
  if (!guard) throw new Error('requireDelegator_ not found');
  if (!/row\.delegator_email/.test(guard[0]))
    throw new Error('the guard does not compare against the row\'s own delegator_email — a forwarded link could be approved by the wrong person');
  ['lookupDelegation', 'approveDelegation', 'denyDelegation'].forEach(name => {
    const fn = src.match(new RegExp('function ' + name + '[\\s\\S]*?\\n\\}'));
    if (!fn || !/requireDelegator_\(/.test(fn[0])) throw new Error(name + ' does not call requireDelegator_');
  });
});

check('every public gateway API function is actually routable from doPost', () => {
  // AgentApi.gs defining a function does not expose it — gateway/Code.gs's
  // AGENT_API_ACTIONS whitelist is what makes it callable, and the two drift
  // silently. All three delegation endpoints shipped unreachable exactly this
  // way: deployed, unit-green, and answering "Unknown action" to every real
  // call until a direct curl against the live endpoint caught it.
  const api = readFileSync('gateway/AgentApi.gs', 'utf8');
  const router = readFileSync('gateway/Code.gs', 'utf8');
  const table = router.match(/const AGENT_API_ACTIONS = \{[\s\S]*?\n\};/);
  if (!table) throw new Error('AGENT_API_ACTIONS not found in gateway/Code.gs');

  const exposed = new Set([...table[0].matchAll(/^\s*(\w+):/gm)].map(m => m[1]));
  const defined = extractFunctions_(api).map(f => f.name).filter(n => !n.endsWith('_'));
  const unroutable = defined.filter(n => !exposed.has(n));
  if (unroutable.length)
    throw new Error('defined in AgentApi.gs but missing from AGENT_API_ACTIONS, so unreachable: ' + unroutable.join(', '));

  const dangling = [...exposed].filter(n => !defined.includes(n));
  if (dangling.length)
    throw new Error('routed in AGENT_API_ACTIONS but not defined in AgentApi.gs, so doPost would throw: ' + dangling.join(', '));
});

check('every link handed to a human is Workspace-scoped, not account-ambiguous', () => {
  // A plain /macros/s/<id>/exec link resolves against whatever Google account
  // is active in that browser. The first delegator to receive one was also
  // signed into a personal gmail.com account, so Google demanded
  // re-verification of an account that could never be authorized, and their
  // managed device blocked that re-auth — leaving them stuck on "Verify it's
  // you / Something went wrong" with nothing suggesting the account was the
  // problem. From their side the tool was simply broken.
  const src = readFileSync('admin/Delegation.gs', 'utf8');
  const fn = src.match(/function delegationApprovalUrl_[\s\S]*?\n\}/);
  if (!fn) throw new Error('delegationApprovalUrl_ not found');
  if (!/domainScopedUrl_\(/.test(fn[0]))
    throw new Error('the approval link is not domain-scoped — a delegator signed into a personal Google account will dead-end before ever reaching the page');
  // ...but only for delegators the /a/ form can actually serve. It requires
  // an account in that Workspace, so scoping an external test delegator's
  // link makes it reject the only account that could use it.
  if (!/endsWith\('@' \+ REPLY_TO_DOMAIN\)/.test(fn[0]))
    throw new Error('delegationApprovalUrl_ scopes unconditionally — an external delegator would get a /a/macros/ link their account cannot open');
  if (!/delegationApprovalUrl_\(\s*\w+\s*,\s*\w+/.test(src.replace(/function delegationApprovalUrl_[\s\S]*?\n\}/, '')))
    throw new Error('a caller of delegationApprovalUrl_ omits the delegator email, so it cannot pick the right URL form');

  const cfg = readFileSync('shared/Config.gs', 'utf8');
  const helper = cfg.match(/function domainScopedUrl_[\s\S]*?\n\}/);
  if (!helper) throw new Error('domainScopedUrl_ not found in shared/Config.gs');
  if (!/\/a\/macros\/'\s*\+\s*REPLY_TO_DOMAIN/.test(helper[0]))
    throw new Error('domainScopedUrl_ does not build the /a/macros/<domain>/ form');
  if (!/indexOf\('\/a\/macros\/'\)/.test(helper[0]))
    throw new Error('domainScopedUrl_ is not idempotent — double-scoping an already-scoped URL would produce a dead link');
});

check('no HTML file contains an empty or malformed Apps Script scriptlet', () => {
  // The template engine scans the ENTIRE file, not just markup — a scriptlet
  // written inside a JS comment is still compiled. An empty one becomes
  // `output += ;`, throwing "Unexpected token ';'" from evaluate(), reported
  // against the .gs file that called it with nothing pointing back here.
  //
  // This shipped: a comment explaining the difference between the escaping
  // and raw print tags wrote both of them out literally, and took the whole
  // approval page down. The suite passed the entire time, because every
  // check looked at .gs syntax and none looked at the templates.
  const htmlFiles = [];
  ['admin/ui', 'agent/ui'].forEach(dir => {
    try {
      readdirSync(dir).filter(f => f.endsWith('.html')).forEach(f => htmlFiles.push(`${dir}/${f}`));
    } catch { /* directory may not exist in every project */ }
  });
  if (!htmlFiles.length) throw new Error('no UI templates found — this check would be silently vacuous');

  htmlFiles.forEach(path => {
    const src = readFileSync(path, 'utf8');
    // Every scriptlet, whatever its form: <? ?>, <?= ?>, <?!= ?>
    const scriptlets = [...src.matchAll(/<\?(!?=?)([\s\S]*?)\?>/g)];
    scriptlets.forEach(m => {
      if (!m[2].trim()) {
        const line = src.slice(0, m.index).split('\n').length;
        throw new Error(`${path}:${line} has an empty scriptlet "${m[0]}" — it compiles to invalid JS and breaks the whole page`);
      }
    });
    // An unbalanced opener is the other way to produce a template that only
    // fails at evaluate() time, long after any push or unit check.
    const openers = (src.match(/<\?/g) || []).length;
    const closers = (src.match(/\?>/g) || []).length;
    if (openers !== closers)
      throw new Error(`${path} has ${openers} scriptlet openers but ${closers} closers — the template will not compile`);
  });
});

check('the approval token reaches the page uncorrupted by template escaping', () => {
  // <?= ?> HTML-escapes its output. Applied to JSON.stringify's quotes it
  // emits &quot;, and a <script> block does not decode entities — so the
  // token either arrives mangled or the block fails to parse. The unescaped
  // form is correct here precisely because the server restricts the value to
  // hex first, so both halves of that bargain are checked together.
  const html = readFileSync('agent/ui/Approve.html', 'utf8');
  if (/<\?=\s*JSON\.stringify\(token\)/.test(html))
    throw new Error('token is printed with <?= ?>, which HTML-escapes it inside a <script> block');
  if (!/<\?!=\s*JSON\.stringify\(token\)/.test(html))
    throw new Error('token is not printed as a JSON literal — an unquoted value would be a syntax error');

  const web = readFileSync('agent/Web.gs', 'utf8');
  if (!/replace\(\/\[\^0-9a-fA-F\]\/g, ''\)/.test(web))
    throw new Error('the token is printed unescaped but not restricted to hex first — that combination is an injection into the page script');
});

check('an operator cannot name themselves as their own delegator', () => {
  const src = readFileSync('admin/Delegation.gs', 'utf8');
  if (!/delegator === requester/.test(src))
    throw new Error('requestDelegation does not block asking yourself — that would be a self-grant with extra steps');
});

// ── Multi-tenancy ───────────────────────────────────────────────────────
// One agent deployment serves every delegator (executeAs USER_ACCESSING +
// access DOMAIN). That is what lets a CTO approve by opening a link instead
// of being onboarded onto a platform — and it means anything keyed to "this
// person" must live in UserProperties. ScriptProperties is one shared store:
// putting a sender secret there made each new delegator silently clobber the
// last one, and both then failed to authenticate.

check('the agent web app is reachable by delegators, and never anonymously', () => {
  const manifest = JSON.parse(readFileSync('agent/appsscript.json', 'utf8'));
  const access = manifest.webapp.access;
  if (access !== 'DOMAIN' && access !== 'ANYONE')
    throw new Error('agent webapp access is "' + access + '" — a delegator could not open their own approval link');
  if (access === 'ANYONE_ANONYMOUS')
    throw new Error('the agent must never be anonymous: it runs as the visitor and sends mail as them');
  if (manifest.webapp.executeAs !== 'USER_ACCESSING')
    throw new Error('agent webapp executeAs is "' + manifest.webapp.executeAs + '" — it must run as the visitor for their approval to be their own act');

  // ANYONE removes the domain restriction as a barrier, so the in-code guard
  // becomes the only thing keeping strangers out. Refuse the combination
  // unless that guard is actually applied on entry.
  if (access === 'ANYONE') {
    const web = readFileSync('agent/Web.gs', 'utf8');
    const doGet = web.match(/function doGet[\s\S]*?\n\}/);
    if (!doGet || !/isAllowedAgentUser_\(/.test(doGet[0]))
      throw new Error('access:ANYONE without isAllowedAgentUser_ in doGet — every signed-in Google account on earth could reach the agent');
    const approve = readFileSync('agent/Approve.gs', 'utf8');
    if (!/isAllowedAgentUser_\(/.test(approve.match(/function approveDelegationFromPage[\s\S]*?\n\}/)[0]))
      throw new Error('access:ANYONE without isAllowedAgentUser_ in approveDelegationFromPage');
  }
});

check('reply-to and unsubscribe addresses use the sender\'s own domain', () => {
  // Splicing the local part onto REPLY_TO_DOMAIN is right only while every
  // sender is inside the domain. A sender at gmail.com would have advertised
  // a Reply-To at moveinsync.com that does not exist, bouncing every reply.
  const src = readFileSync('agent/Onboard.gs', 'utf8');
  const fn = src.match(/function taggedOwnAddress_[\s\S]*?\n\}/);
  if (!fn) throw new Error('taggedOwnAddress_ not found');
  if (/REPLY_TO_DOMAIN/.test(fn[0]))
    throw new Error('the address is built from REPLY_TO_DOMAIN rather than the sender\'s own address');
  ['replyToAddress_', 'unsubscribeAddress_'].forEach(name => {
    const f = src.match(new RegExp('function ' + name + '[\\s\\S]*?\\n\\}'));
    if (!f || !/taggedOwnAddress_\(/.test(f[0])) throw new Error(name + ' does not go through taggedOwnAddress_');
  });
});

check('approval is decided per sender: blanket, explicit, rejected, expired, and one approver never clears the rest', () => {
  const ctx = vm.createContext({});
  vm.runInContext(readFileSync('shared/Config.gs', 'utf8') + '\n' + readFileSync('shared/SenderState.gs', 'utf8') + '\n' + readFileSync('shared/Approval.gs', 'utf8'), ctx);
  const now = new Date('2026-12-10T10:00:00Z');
  const sender = (email, extra) => ({ email, status: 'active', sends_expire_at: '', last_heartbeat: now.toISOString(), ...extra });
  const blanket = (email) => ({ delegator_email: email, status: 'approved', approval_mode: 'blanket' });
  const perCampaign = (email) => ({ delegator_email: email, status: 'approved', approval_mode: 'per_campaign' });
  const c = (pool, extra) => ({ id: 'c1', sender_pool: pool.join(','), ...extra });
  const run = (campaign, data) => ctx.approvalStateFromData_(campaign, { senders: [], delegations: [], approvals: [], ...data }, now);

  // blanket approval permits launching with no further action
  let r = run(c(['a@moveinsync.com']), { senders: [sender('a@moveinsync.com')], delegations: [blanket('a@moveinsync.com')] });
  if (!r.ok || r.via !== 'blanket') throw new Error('a blanket sender should clear the gate: ' + JSON.stringify(r));
  // ...but not once the window they granted has ended
  r = run(c(['a@moveinsync.com']), { senders: [sender('a@moveinsync.com', { sends_expire_at: '2026-12-01T00:00:00Z' })], delegations: [blanket('a@moveinsync.com')] });
  if (r.ok || r.perSender[0].state !== 'unavailable') throw new Error('an expired window still counted as approval: ' + JSON.stringify(r));
  // a per-campaign sender must approve THIS campaign
  r = run(c(['a@moveinsync.com']), { senders: [sender('a@moveinsync.com')], delegations: [perCampaign('a@moveinsync.com')] });
  if (r.ok || r.perSender[0].state !== 'waiting') throw new Error('a per-campaign sender cleared the gate without approving: ' + JSON.stringify(r));
  r = run(c(['a@moveinsync.com']), { senders: [sender('a@moveinsync.com')], delegations: [perCampaign('a@moveinsync.com')],
    approvals: [{ campaign_id: 'c1', sender_email: 'a@moveinsync.com', decision: 'approved' }] });
  if (!r.ok || r.via !== 'explicit') throw new Error('an explicit approval did not clear the gate: ' + JSON.stringify(r));
  // approval of a DIFFERENT campaign counts for nothing here
  r = run(c(['a@moveinsync.com']), { senders: [sender('a@moveinsync.com')], delegations: [perCampaign('a@moveinsync.com')],
    approvals: [{ campaign_id: 'other', sender_email: 'a@moveinsync.com', decision: 'approved' }] });
  if (r.ok) throw new Error('another campaign\'s approval was honoured');
  // several senders: one approving must not clear the others
  const two = { senders: [sender('a@moveinsync.com'), sender('b@moveinsync.com')], delegations: [perCampaign('a@moveinsync.com'), perCampaign('b@moveinsync.com')],
    approvals: [{ campaign_id: 'c1', sender_email: 'a@moveinsync.com', decision: 'approved' }] };
  r = run(c(['a@moveinsync.com', 'b@moveinsync.com']), two);
  if (r.ok || r.pending.join() !== 'b@moveinsync.com') throw new Error('one of two approving cleared the gate: ' + JSON.stringify(r));
  r = run(c(['a@moveinsync.com', 'b@moveinsync.com']), { ...two, approvals: [...two.approvals, { campaign_id: 'c1', sender_email: 'b@moveinsync.com', decision: 'approved' }] });
  if (!r.ok) throw new Error('both approving should clear the gate: ' + JSON.stringify(r));
  // a rejection wins over everything, even a standing blanket approval
  r = run(c(['a@moveinsync.com']), { senders: [sender('a@moveinsync.com')], delegations: [blanket('a@moveinsync.com')],
    approvals: [{ campaign_id: 'c1', sender_email: 'a@moveinsync.com', decision: 'rejected' }] });
  if (r.ok || r.perSender[0].state !== 'rejected') throw new Error('a rejection was overridden: ' + JSON.stringify(r));
  // campaigns approved before per-sender approvals existed still launch (single sender), and bind to the named approver otherwise
  r = run(c(['a@moveinsync.com'], { exec_approved_by: 'a@moveinsync.com', exec_approved_at: '2026-12-01T00:00:00Z' }), { senders: [sender('a@moveinsync.com')] });
  if (!r.ok || r.via !== 'legacy') throw new Error('an old single-sender approval stopped working: ' + JSON.stringify(r));
  r = run(c(['a@moveinsync.com', 'b@moveinsync.com'], { exec_approved_by: 'a@moveinsync.com', exec_approved_at: '2026-12-01T00:00:00Z' }), { senders: [sender('a@moveinsync.com'), sender('b@moveinsync.com')] });
  if (r.ok || r.pending.join() !== 'b@moveinsync.com') throw new Error('an old approval by one sender cleared a second sender: ' + JSON.stringify(r));
});
check('the sender decision path records per-sender rows and the review queue shows a campaign until THAT sender decides', () => {
  const gw = readFileSync('gateway/AgentApi.gs', 'utf8');
  const decide = gw.match(/function decideCampaignAsSender[\s\S]*?\n\}/)[0];
  if (!/recordCampaignApproval_\(campaignId, email, 'approved'/.test(decide) || !/recordCampaignApproval_\(campaignId, email, 'rejected'/.test(decide))
    throw new Error('decideCampaignAsSender does not record a per-sender decision');
  if (/exec_approved_at:\s*new Date/.test(decide)) throw new Error('decideCampaignAsSender still stamps the whole campaign as approved');
  const pending = gw.match(/function pendingCampaignsForSender[\s\S]*?\n\}/)[0];
  if (!/approvalStateFromData_/.test(pending) || /c\.exec_approved_at\)\s*return false/.test(pending))
    throw new Error('the review queue still hides a campaign once ANY sender approved it');
});
check('the admin console never resolves identity from the effective user', () => {
  // The console runs executeAs USER_DEPLOYING so that Sheet access happens as
  // the owner — which is what lets a colleague use it without being given raw
  // access to the spreadsheet, and therefore without being able to edit
  // sends_expire_at or the suppression list by hand.
  //
  // The price is that getEffectiveUser() is ALWAYS the owner. Using it for
  // identity, or falling back to it when getActiveUser() is blank, would
  // promote every visitor in the domain to full admin under the owner's name,
  // with the audit log recording the owner as the actor. Blank must deny.
  const manifest = JSON.parse(readFileSync('admin/appsscript.json', 'utf8'));
  if (manifest.webapp.executeAs !== 'USER_DEPLOYING')
    throw new Error('admin executeAs is "' + manifest.webapp.executeAs + '" — under USER_ACCESSING every console user needs Drive access to the Sheet, which hands them the ability to bypass every guard in the code');

  readdirSync('admin').filter(f => f.endsWith('.gs')).forEach(f => {
    const src = readFileSync(`admin/${f}`, 'utf8');
    if (/getEffectiveUser\(/.test(src))
      throw new Error(`admin/${f} calls getEffectiveUser() — under USER_DEPLOYING that is always the owner, so it cannot identify anyone`);
  });

  const code = readFileSync('admin/Code.gs', 'utf8');
  const fn = code.match(/function requireAdmin_[\s\S]*?\n\}/);
  if (!fn) throw new Error('requireAdmin_ not found');
  if (!/throw new Error/.test(fn[0]))
    throw new Error('requireAdmin_ does not throw — a blank or unknown identity must be denied, never allowed through');
});

check('the tracked-link endpoint is not an open redirect: it forwards only a real send to an address that campaign links to', () => {
  // It lives on script.google.com and takes a destination as a parameter, so it must not forward wherever it is told.
  const gw = createFakeApps({ project: 'gateway' }); gw.bootstrap();
  gw.insert('Campaigns', [
    { id: 'c1', name: 'T', status: 'running', subject: 's', preheader: 'p', body_source: '<p>See <a href="https://www.moveinsync.com/demo?x=1">this</a> {{unsubscribe}}</p>', sender_pool: 'a@moveinsync.com', tz_mode: 'sender' },
    { id: 'c2', name: 'Per-person links', status: 'running', subject: 's', preheader: 'p', body_source: '<a href="{{{link}}}">go</a> {{unsubscribe}}', sender_pool: 'a@moveinsync.com', tz_mode: 'sender' },
  ]);
  gw.insert('Queue', [
    { id: 'q1', campaign_id: 'c1', recipient_id: 'r1', sender_email: 'a@moveinsync.com', status: 'sent', tracking_id: 'abc123' },
    { id: 'q2', campaign_id: 'c2', recipient_id: 'r2', sender_email: 'a@moveinsync.com', status: 'sent', tracking_id: 'def456' },
  ]);
  const go = (ln, u) => String(gw.call('handleTrackedLink_', { parameter: { ln, u } }).h);
  const forwards = (h) => /window\.top\.location\.replace\(/.test(h);
  // The page runs inside Google's frame: anything that moves only the frame shows "refused to connect" on sites that
  // refuse to be framed (moveinsync.com does). It must move the whole tab, and its button must open in the whole tab.
  const page = String(gw.call('trackedLinkPage_', 'https://www.moveinsync.com/demo?x=1&utm=2'));
  if (/http-equiv="refresh"/i.test(page)) throw new Error('the hop still moves only the frame (meta refresh)');
  if (!/<base target="_top">/.test(page) || !/<a href="https:\/\/www\.moveinsync\.com\/demo\?x=1&amp;utm=2" target="_top"/.test(page)) throw new Error('the Continue button does not open in the whole tab');
  if (!page.includes('window.top.location.replace("https://www.moveinsync.com/demo?x=1&utm=2")')) throw new Error('the hop does not move the whole tab to the exact address');
  const sneaky = String(gw.call('trackedLinkPage_', 'https://www.moveinsync.com/"></script><script>alert(1)</script>'));
  if (/<\/script><script>alert/.test(sneaky)) throw new Error('an address can break out of the page');
  if (!forwards(go('abc123', 'https://www.moveinsync.com/demo?x=1&utm=2'))) throw new Error('a real link in a real send stopped working');
  if (gw.rows('Tracking').filter((r) => r.kind === 'click').length !== 1) throw new Error('the click was not recorded');
  const refused = {
    'another site, real id': ['abc123', 'https://evil.example/login'],
    'made-up id': ['nope', 'https://www.moveinsync.com/demo'],
    'no id': ['', 'https://evil.example/'],
    'javascript:': ['abc123', 'javascript:alert(1)'],
    'user@host trick': ['abc123', 'https://www.moveinsync.com@evil.example/'],
    'backslash trick': ['abc123', 'https://evil.example\\@www.moveinsync.com/'],
    'line break': ['abc123', 'https://www.moveinsync.com/\nhttps://evil.example'],
  };
  Object.keys(refused).forEach((k) => { if (forwards(go(...refused[k]))) throw new Error('forwarded: ' + k); });
  if (!forwards(go('def456', 'https://anything.example/for-this-person'))) throw new Error('a campaign whose links are per-person merge tags lost its links');
  if (forwards(go('nope', 'https://anything.example/'))) throw new Error('a per-person campaign must still need a real id');
  if (gw.rows('Tracking').filter((r) => r.kind === 'click').length !== 2) throw new Error('a refused link was recorded as a click');
});

check('tracking never rewrites the unsubscribe link', () => {
  // An opt-out has to work even if the gateway is down. Routing it through
  // our own redirect to count a click trades a compliance guarantee for a
  // metric, which is not a trade worth making.
  const src = readFileSync('shared/Tracking.gs', 'utf8');
  const fn = src.match(/function shouldTrackLink_[\s\S]*?\n\}/);
  if (!fn) throw new Error('shouldTrackLink_ not found');
  if (!/unsub/i.test(fn[0]))
    throw new Error('unsubscribe links are not excluded from click tracking');
  if (!/\^https\?:\\\/\\\//.test(fn[0]))
    throw new Error('non-http links (mailto:, tel:, #) are not excluded, so rewriting would break them');
});

check('tracking URLs carry an opaque id, never the recipient address', () => {
  // Query strings end up in mail-client logs, proxies and browser history.
  // Putting an address there leaks who was mailed to anyone who sees a URL.
  const shared = readFileSync('shared/Tracking.gs', 'utf8');
  ['trackingPixelUrl_', 'trackedLinkUrl_'].forEach(name => {
    const fn = shared.match(new RegExp('function ' + name + '[\\s\\S]*?\\n\\}'));
    if (!fn) throw new Error(name + ' not found');
    if (/email|recipient/i.test(fn[0]))
      throw new Error(name + ' references an address — tracking URLs must carry only an opaque id');
  });
});

check('a tracking request can only ever append to the log', () => {
  // These handlers are reachable anonymously by anyone on the internet. The
  // entire blast radius must be one appended row.
  const src = readFileSync('gateway/Tracking.gs', 'utf8');
  ['updateRow_', 'upsertRow_', 'setKillSwitch_', 'sendMessage_'].forEach(bad => {
    if (new RegExp('\\b' + bad + '\\(').test(src))
      throw new Error(`gateway/Tracking.gs calls ${bad}() — an anonymous endpoint must not be able to change state`);
  });
  if (!/appendRow_\('Tracking'/.test(src))
    throw new Error('tracking events are not appended to the Tracking tab');
});

check('open rates separate machine prefetches from people', () => {
  // Apple Mail Privacy Protection loads images on the recipient's behalf. An
  // open rate that silently counts those is not measuring humans, and
  // reporting it as if it were would be the dishonest default.
  const analytics = readFileSync('admin/Analytics.gs', 'utf8');
  if (!/humanOpenRate/.test(analytics))
    throw new Error('no human-only open rate is computed');
  if (!/machine_suspected/.test(analytics))
    throw new Error('machine-suspected opens are not distinguished in reporting');
  const tracking = readFileSync('gateway/Tracking.gs', 'utf8');
  if (!/OPEN_MACHINE_WINDOW_SEC/.test(tracking))
    throw new Error('nothing flags an open that arrives implausibly fast after the send');
});

check('CSV export quotes fields that would otherwise corrupt the file', () => {
  // A company name containing a comma, or an error string containing a
  // newline, silently shifts every later column — the classic way to produce
  // an export that looks fine and is wrong.
  const src = readFileSync('admin/Analytics.gs', 'utf8');
  const fn = src.match(/function csvCell_[\s\S]*?\n\}/);
  if (!fn) throw new Error('csvCell_ not found');
  if (!/\[",\\n\\r\]/.test(fn[0]))
    throw new Error('csvCell_ does not detect commas, quotes and newlines');
  if (!/replace\(\/"\/g, '""'\)/.test(fn[0]))
    throw new Error('csvCell_ does not double embedded quotes, which is how RFC-4180 escapes them');
});

check('every element id the console script touches exists in some template', () => {
  // This is the highest-consequence, lowest-visibility bug shape in the whole
  // UI. `$('missingId').onclick = fn` at top level throws a TypeError, which
  // aborts the REST OF THE SCRIPT — so a feature hundreds of lines further
  // down simply never initialises, with no error on screen and nothing in the
  // page to suggest a connection.
  //
  // It shipped exactly that way: rewriting the Access tab dropped
  // btnRefreshGrants, whose unguarded handler sat 15 lines above the test-send
  // wiring. The "Send as" dropdown rendered permanently blank, and every
  // other probe passed, because nothing was broken except that the code
  // filling it never ran.
  const idx = readFileSync('admin/ui/Index.html', 'utf8');
  const script = idx.slice(idx.indexOf('<script>'));
  const referenced = new Set([...script.matchAll(/\$\('([A-Za-z0-9_]+)'\)/g)].map(m => m[1]));

  const defined = new Set();
  readdirSync('admin/ui').filter(f => f.endsWith('.html')).forEach(f => {
    const s = readFileSync(`admin/ui/${f}`, 'utf8');
    [...s.matchAll(/id="([A-Za-z0-9_]+)"/g)].forEach(m => defined.add(m[1]));
  });

  // A reference guarded by `if ($('x'))` is a deliberate optional lookup.
  const missing = [...referenced].filter(id => {
    if (defined.has(id)) return false;
    return !new RegExp(`if\\s*\\(\\s*\\$\\('${id}'\\)`).test(script);
  });
  if (missing.length)
    throw new Error('referenced by the script but defined in no template, so the script aborts at the first one: ' + missing.join(', '));
});

check('the self-test exercises the console\'s own functions, not a reimplementation of them', () => {
  // The empty "Send as" dropdown is the case this exists for: the data was
  // fine, the Sheet was fine, the gateway was fine — listAvailableSenders
  // simply threw, the call site had no failure handler, and the control
  // rendered blank and silent. Every infrastructure probe passed. Only
  // calling the real function catches that.
  const src = readFileSync('admin/SelfTest.gs', 'utf8');
  const fn = src.match(/function probeConsoleFunctions_[\s\S]*?\n\}\n/);
  if (!fn) throw new Error('probeConsoleFunctions_ not found');
  ['listAvailableSenders', 'listDelegations', 'listCampaigns', 'senderStatus']
    .forEach(name => {
      if (!fn[0].includes(name + '()')) throw new Error(`probeConsoleFunctions_ does not call ${name}() — a console function nobody probes can break silently`);
    });
  if (!/function probeTestSendReadiness_/.test(src))
    throw new Error('nothing probes whether a test send is actually possible, which is the most common thing an operator does');
});

check('every UI call that renders a control has a failure handler', () => {
  // A google.script.run call with no failure handler fails invisibly: the
  // success callback never runs, so whatever it was going to populate stays
  // empty, and the operator sees a blank control rather than an error. That
  // is how a dead "Send as" dropdown looked identical to an empty one.
  const src = readFileSync('admin/ui/Index.html', 'utf8');
  const CRITICAL = [
    'listAvailableSenders', 'listDelegations', 'listCampaigns',
    'getBootstrap', 'runSelfTest', 'runSelfTestAndRepair',
  ];
  const missing = CRITICAL.filter(name => {
    // Take the chain leading up to this call: back to the google.script.run
    // that starts it.
    const idx = src.indexOf('.' + name + '(');
    if (idx === -1) return false; // not wired up here at all
    const start = src.lastIndexOf('google.script.run', idx);
    if (start === -1) return true;
    return !src.slice(start, idx).includes('withFailureHandler');
  });
  if (missing.length)
    throw new Error('no failure handler, so these fail silently and leave a blank control: ' + missing.join(', '));
});

check('self-test repairs can only ever narrow what the system does', () => {
  // runSelfTestAndRepair is wired into a 15-minute trigger, so its repairs
  // run unattended. Anything that could GRANT — extend a window, register a
  // sender, send a message — must never be reachable from here, no matter how
  // convenient. Cancelling, closing and recreating a tab are the whole
  // permitted vocabulary.
  const src = readFileSync('admin/SelfTest.gs', 'utf8');
  // Reads are how probes detect problems and are fine. What must never appear
  // is a WRITE — a field appearing as an object-literal key is how every
  // mutation in this codebase is expressed (updateRow_/upsertRow_ take a patch
  // object), so that is what these match.
  const forbidden = [
    ['sends_expire_at\\s*:', 'a repair must never touch anyone\'s sending window'],
    ['sends_granted_by\\s*:', 'a repair must never rewrite who authorized a sender'],
    ['upsertRow_\\(\\s*\'Senders\'', 'a repair must never create or modify a sender'],
    ['updateRow_\\(\\s*\'Senders\'', 'a repair must never modify a sender'],
    ['\'AccessGrants\'', 'a repair must never grant console access'],
    ['sendMessage_\\(|MailApp\\.|GmailApp\\.', 'a repair must never send mail'],
    ['claim_token\\s*:', 'a repair must never mint or alter an approval token'],
  ];
  forbidden.forEach(([pattern, why]) => {
    if (new RegExp(pattern).test(src)) throw new Error(why + ' (matched /' + pattern + '/ in admin/SelfTest.gs)');
  });

  // The read-only entry point must stay read-only, or "safe to run" is a lie.
  const readOnly = src.match(/function runSelfTest\(\)[\s\S]*?\n\}/);
  if (!readOnly) throw new Error('runSelfTest not found');
  if (/updateRow_|appendRow_|ensureSchema_/.test(readOnly[0]))
    throw new Error('runSelfTest writes — it is documented and offered in the UI as read-only');
});

check('the recurring monitor actually runs the self-test', () => {
  // A prober nobody runs is decoration. The detectors watch data flow; the
  // self-test watches the machinery, and the failures that reached real people
  // were all machinery — invisible to the detectors precisely because nothing
  // was flowing.
  const src = readFileSync('admin/Monitor.gs', 'utf8');
  const fn = src.match(/function runHealthCheck_[\s\S]*?\n\}/);
  if (!fn) throw new Error('runHealthCheck_ not found');
  if (!/runSelfTestProbes_\(/.test(fn[0]))
    throw new Error('the 15-minute check does not run the self-test, so machinery failures stay invisible until a human clicks something');
  if (!/try\s*\{/.test(fn[0]))
    throw new Error('the self-test is not wrapped — a throw inside it would take out the whole health check');
});

check('the agent resolves its own identity in trigger context, not just in the web app', () => {
  // Session.getActiveUser() returns "" inside a time-driven trigger,
  // especially when the trigger's owner is not the script's owner — which is
  // every delegator on this shared deployment. tick() then heartbeat'd with a
  // blank email, the gateway answered "Unknown sender: ", and tick()'s catch
  // swallowed it, leaving a registered sender whose heartbeat silently never
  // advanced. getEffectiveUser() resolves correctly in both contexts.
  const src = readFileSync('agent/CentralClient.gs', 'utf8');
  const fn = src.match(/function getMyEmail_[\s\S]*?\n\}/);
  if (!fn) throw new Error('getMyEmail_ not found');
  if (!/getEffectiveUser\(\)/.test(fn[0]))
    throw new Error('getMyEmail_ does not use getEffectiveUser() — it returns empty inside a trigger, so the agent never identifies itself');
  const effIdx = fn[0].indexOf('getEffectiveUser');
  const actIdx = fn[0].indexOf('getActiveUser');
  if (actIdx !== -1 && actIdx < effIdx)
    throw new Error('getActiveUser() is consulted before getEffectiveUser() — the trigger case must win');
});

check('a failing tick is recorded where the sender can see it', () => {
  // tick() catches everything, so a tick that fails every run and a trigger
  // that never fired are indistinguishable from outside — identical symptom,
  // completely different fix. Logger is not readable by a delegator.
  const src = readFileSync('agent/Sender.gs', 'utf8');
  const fn = src.match(/function tick\(\)[\s\S]*?\n\}/);
  if (!fn) throw new Error('tick() not found');
  if (!/recordTickOutcome_\(false/.test(fn[0]))
    throw new Error('tick() does not record its failures, so a silently failing agent looks identical to one that never ran');
  if (!/recordTickOutcome_\(true/.test(fn[0]))
    throw new Error('tick() does not record success, so "last check worked" can never be shown');
  const web = readFileSync('agent/Web.gs', 'utf8');
  if (!/p\.tick === '1'/.test(web))
    throw new Error('no route to run a poll on demand — diagnosis would mean waiting on the timer to learn nothing');
});

check('the agent tick uses a per-user lock, not a script-wide one', () => {
  // One deployment serves every delegator. A script lock is shared across all
  // of them, so one sender's tick would block every other sender's — silently
  // serialising agents that are meant to be independent, and looking like
  // random missed polls rather than contention.
  const src = readFileSync('agent/Sender.gs', 'utf8');
  const fn = src.match(/function tick\(\)[\s\S]*?\n\}/);
  if (!fn) throw new Error('tick() not found');
  if (/getScriptLock\(/.test(fn[0]))
    throw new Error('tick() takes a script-wide lock — one sender would block every other sender on this deployment');
  if (!/getUserLock\(/.test(fn[0]))
    throw new Error('tick() takes no user lock, so overlapping ticks for one sender could stack up');
});

check('a failed poll-trigger install is reported, never thrown away', () => {
  // The central approval is committed before the trigger is installed and
  // cannot be unwound from the page. Throwing here would show an error for
  // something that succeeded while leaving an active sender whose agent never
  // polls — live-looking, and doing nothing.
  const src = readFileSync('agent/Approve.gs', 'utf8');
  const fn = src.match(/function approveDelegationFromPage[\s\S]*?\n\}/);
  if (!fn) throw new Error('approveDelegationFromPage not found');
  if (!/try\s*\{[\s\S]*ensureAgentTrigger_\(\)/.test(fn[0]))
    throw new Error('ensureAgentTrigger_ is not wrapped — a trigger failure would surface as a failed approval that actually succeeded');
  if (!/trigger:/.test(fn[0]))
    throw new Error('the approval result does not report trigger state, so the page cannot warn about a sender that will never poll');

  const web = readFileSync('agent/Web.gs', 'utf8');
  if (!/p\.repair === '1'/.test(web))
    throw new Error('no repair route — a delegator whose trigger failed would have to revoke and re-approve from scratch');
});

check('no per-person agent state is kept in the shared ScriptProperties store', () => {
  // One documented exception: legacyScriptSecret_ READS the pre-multi-tenant
  // location so an existing agent can recover its own secret. Reading is
  // safe; the value is only adopted after the gateway confirms it belongs to
  // the calling account. Writing per-person state there is what caused the
  // original clobbering bug and stays banned outright.
  readdirSync('agent').filter(f => f.endsWith('.gs')).forEach(f => {
    const src = readFileSync(`agent/${f}`, 'utf8');
    const legacyReader = src.match(/function legacyScriptSecret_[\s\S]*?\n\}/);
    const withoutException = legacyReader ? src.replace(legacyReader[0], '') : src;

    if (/getScriptProperties\(\)/.test(withoutException))
      throw new Error(`agent/${f} uses getScriptProperties() outside legacyScriptSecret_ — that store is shared across every delegator on this deployment; use userProps_() instead`);

    if (legacyReader && /setProperty|deleteProperty/.test(legacyReader[0]))
      throw new Error('legacyScriptSecret_ writes to ScriptProperties — it may only read the legacy value');
  });

  // The adoption path must verify with the gateway rather than trusting the
  // shared store, or one sender would inherit another's credential.
  const client = readFileSync('agent/CentralClient.gs', 'utf8');
  const adopt = client.match(/function adoptLegacySecretIfValid_[\s\S]*?\n\}/);
  if (!adopt) throw new Error('adoptLegacySecretIfValid_ not found');
  if (!/callCentralRaw_\(/.test(adopt[0]))
    throw new Error('the legacy secret is adopted without asking the gateway to validate it — on a shared deployment that hands one sender another sender\'s credential');
});

check('only admin/Store.gs (and its synced copy) may reference SpreadsheetApp', () => {
  // Real violation caught while building admin/Monitor.gs: it called
  // SpreadsheetApp.openById directly in three places, breaking the one
  // invariant that makes a future Firestore migration a one-file change.
  // Nothing had ever enforced the rule Store.gs's own header comment states.
  const ALLOWED = new Set(['admin/Store.gs', 'gateway/Store.gs']);
  const offenders = [];
  ['admin', 'agent', 'gateway'].forEach(dir => {
    readdirSync(dir).filter(f => f.endsWith('.gs')).forEach(f => {
      const path = `${dir}/${f}`;
      if (ALLOWED.has(path)) return;
      if (/\bSpreadsheetApp\b/.test(stripComments_(readFileSync(path, 'utf8')))) offenders.push(path);
    });
  });
  if (offenders.length) throw new Error('SpreadsheetApp referenced outside Store.gs: ' + offenders.join(', '));
});

check('every .gs file in admin/, agent/, gateway/, and shared/ is syntactically valid', () => {
  // Caught a real bug writing this: an unescaped apostrophe inside a single-
  // quoted string in admin/Monitor.gs ("their agent's authorization") was a
  // silent syntax error that only the earlier, narrower client-script check
  // couldn't see — it only ever looked at Index.html's <script> block, never
  // at the .gs files themselves. new Function() parses (never executes) each
  // one, which is enough to catch this whole class of error before deploy.
  const dirs = ['admin', 'agent', 'gateway', 'shared'];
  const broken = [];
  dirs.forEach(dir => {
    readdirSync(dir).filter(f => f.endsWith('.gs')).forEach(f => {
      try {
        new Function(readFileSync(`${dir}/${f}`, 'utf8'));
      } catch (e) {
        broken.push(`${dir}/${f}: ${e.message}`);
      }
    });
  });
  if (broken.length) throw new Error(broken.join('; '));
});

check('the client script is syntactically valid (a broken <script> block is a blank white page, not an error)', () => {
  const html = readFileSync('admin/ui/Index.html', 'utf8');
  const m = html.match(/<script>([\s\S]*)<\/script>/);
  if (!m) throw new Error('no <script> block found in admin/ui/Index.html');
  new Function(m[1]); // throws SyntaxError on anything invalid, including reassigning a const
});

check('first paint uses one combined round trip (getBootstrap), not three separate calls', () => {
  const html = readFileSync('admin/ui/Index.html', 'utf8');
  if (!/\.getBootstrap\(\)/.test(html))
    throw new Error('getBootstrap() is not called — first paint regressed to separate getClientConfig/getKillSwitchStatus/listCampaigns round trips');
  const src = readFileSync('admin/Code.gs', 'utf8');
  if (!/function getBootstrap/.test(src)) throw new Error('getBootstrap not defined in admin/Code.gs');
});

check('every UI partial referenced by the shell exists (a missing include renders an error page)', () => {
  const shell = readFileSync('admin/ui/Index.html', 'utf8');
  const refs = [...shell.matchAll(/include_\('ui\/([A-Za-z]+)'\)/g)].map(m => m[1]);
  if (!refs.length) throw new Error('shell includes no partials — expected the tab bodies to be split out');
  refs.forEach(name => {
    if (!readdirSync('admin/ui').includes(name + '.html'))
      throw new Error('admin/ui/Index.html includes ui/' + name + ' but admin/ui/' + name + '.html does not exist');
  });
});

check('health snapshot reports no open/click metrics (there is no tracking pixel to source them from)', () => {
  const src = stripComments_(readFileSync('admin/Health.gs', 'utf8'));
  if (/openRate|open_rate|clickRate|click_rate|pixel/i.test(src))
    throw new Error('an open/click metric appeared — see docs/ANALYTICS.md before adding tracking');
});

check('the live send path renders the preheader and leaves the subject unescaped', () => {
  // Both were missing on first write: the preheader silently never rendered in
  // real mail, and every subject containing & or a quote would have shown the
  // recipient an HTML entity. Neither is visible in preview, which uses its own
  // call site — so only a check across both sites catches it.
  const src = readFileSync('agent/Sender.gs', 'utf8');
  if (!/preheader:\s*job\.campaign\.preheader/.test(src))
    throw new Error('processJob_ does not pass the campaign preheader — it would never appear in real sends');
  const subjectLine = src.match(/const subject = applyMerge_[\s\S]{0,200}/);
  if (!subjectLine || !/escape:\s*false/.test(subjectLine[0]))
    throw new Error('subject is HTML-escaped at send time — recipients would see &amp; literally');
});

check('synthetic queue rows are resolved everywhere they are read (they have no Recipients row)', () => {
  // Two kinds now — seed: (our own mailboxes, pre-launch render check) and
  // test: (any address, any content). Neither has a Recipients row, so every
  // read path has to know. pollDueJobs originally did not: it looked the id
  // up, got null, and silently dropped the send.
  const src = readFileSync('gateway/AgentApi.gs', 'utf8');
  if (!/isSyntheticRecipientId_/.test(src)) throw new Error('no synthetic-row awareness in the gateway');
  if (!/syntheticSeedRecipient_/.test(src)) throw new Error('no synthetic recipient builder');
  // Must cover BOTH prefixes — guarding on seed alone would throw on test rows.
  ['reportSent', 'reportFailed'].forEach(name => {
    const fn = src.match(new RegExp('function ' + name + '[\\s\\S]*?\\n\\}'));
    if (fn && /updateRow_\('Recipients'/.test(fn[0]) && !/isSyntheticRecipientId_/.test(fn[0]))
      throw new Error(name + ' updates Recipients without the synthetic guard — throws on seed and test rows');
  });
});

check('a test send is suppression-checked; only seeds skip it', () => {
  // Seeds go to SEED_MAILBOXES, a fixed list of our own inboxes, so skipping
  // suppression is harmless. A test send goes wherever the operator typed —
  // possibly someone who unsubscribed. "It was only a test" is not a defence.
  const gw = readFileSync('gateway/AgentApi.gs', 'utf8');
  const poll = gw.match(/function pollDueJobs[\s\S]*?\n\}/);
  if (!poll) throw new Error('pollDueJobs not found');
  if (!/hydrateDueJob_\(/.test(poll[0]))
    throw new Error('pollDueJobs no longer resolves jobs through hydrateDueJob_ — the suppression check lives there');
  const hyd = gw.match(/function hydrateDueJob_[\s\S]*?\n\}/);
  if (!hyd) throw new Error('hydrateDueJob_ not found');
  if (!/!isSeedRecipientId_\(q\.recipient_id\)[\s\S]{0,120}isSuppressed_/.test(hyd[0]))
    throw new Error('the suppression skip is not narrowed to seeds only — a test send could reach a suppressed address');

  const admin = readFileSync('admin/TestSend.gs', 'utf8');
  if (!/isSuppressed_\(/.test(admin))
    throw new Error('sendTestEmail does not check suppression at enqueue time');
});

check('test sends never appear in the campaign list', () => {
  // They are campaigns only as an implementation detail — reusing that
  // machinery is what makes a test exercise the real send path — but they
  // are not outreach, and would otherwise bury the real list within a day.
  const src = readFileSync('admin/Campaign.gs', 'utf8');
  const fn = src.match(/function listCampaigns[\s\S]*?\n\}/);
  if (!fn) throw new Error('listCampaigns not found');
  if (!/TEST_CAMPAIGN_STATUS/.test(fn[0]))
    throw new Error('listCampaigns does not filter out test-send campaigns');
});

check('test-send route cannot be aimed at anyone but the signed-in user', () => {
  const src = readFileSync('agent/Web.gs', 'utf8');
  const fn = src.match(/function runSelfTestSend_[\s\S]*?\n\}/);
  if (!fn) throw new Error('runSelfTestSend_ not found');
  if (/p\.(to|email|recipient)/.test(fn[0]))
    throw new Error('test send reads a recipient from the query string — that turns a debug route into an open relay');
  if (!/toEmail:\s*email/.test(fn[0])) throw new Error('test send does not hard-wire the recipient to getMyEmail_()');
});

check('unsubscribe is a blocking preflight check, not a warning', () => {
  const src = readFileSync('admin/Preflight.gs', 'utf8');
  if (!/\{\{unsubscribe\}\}/.test(src)) throw new Error('preflight does not require an unsubscribe token in the body');
  const m = src.match(/unsubscribe_present[\s\S]{0,200}/);
  if (m && /blocking:\s*false/.test(m[0])) throw new Error('unsubscribe check is marked non-blocking');
});

check('agent/appsscript.json scopes are exactly the Tier B set, no more and no fewer', () => {
  const allowed = ['gmail.send', 'gmail.settings.basic', 'gmail.metadata', 'gmail.labels', 'script.send_mail',
    'script.external_request', 'script.scriptapp', 'userinfo.email'];
  const problem = (scopes) => {
    const names = scopes.map((s) => s.replace('https://www.googleapis.com/auth/', ''));
    const extra = names.filter((n) => !allowed.includes(n));
    const missing = allowed.filter((n) => !names.includes(n));
    return extra.length ? 'not allowed: ' + extra.join(', ') : missing.length ? 'missing: ' + missing.join(', ') : '';
  };
  const scopes = JSON.parse(readFileSync('agent/appsscript.json', 'utf8')).oauthScopes;
  if (problem(scopes)) throw new Error(problem(scopes));
  // Broken on purpose: anything that can read or change mail must be refused, and so must losing the label permission.
  ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.modify', 'https://mail.google.com/']
    .forEach((bad) => { if (!problem([...scopes, bad])) throw new Error('not caught: ' + bad); });
  if (!problem(scopes.filter((s) => !/gmail\.labels/.test(s)))) throw new Error('losing gmail.labels was not caught — labels could not be created');
});

check('admin/appsscript.json webapp access stays DOMAIN (agent traffic lives in gateway/, so it can stay tight)', () => {
  const manifest = JSON.parse(readFileSync('admin/appsscript.json', 'utf8'));
  if (manifest.webapp.access !== 'DOMAIN') throw new Error('access is ' + manifest.webapp.access + ' — should be DOMAIN now that doPost/agent traffic lives in gateway/ instead; see docs/ARCHITECTURE.md §2');
  // executeAs deliberately no longer pinned here — it moved to USER_DEPLOYING
  // and is pinned by its own check, together with the constraint that makes
  // that safe (identity from getActiveUser only, blank denies). Under
  // USER_ACCESSING every console user needed Drive access to the Sheet, which
  // would have let them edit sends_expire_at and the suppression list by hand
  // and bypass every guard in the code. See "the admin console never resolves
  // identity from the effective user".
});

check('gateway/appsscript.json is executeAs USER_DEPLOYING + access ANYONE_ANONYMOUS, and carries no gmail.* scopes', () => {
  const manifest = JSON.parse(readFileSync('gateway/appsscript.json', 'utf8'));
  if (manifest.webapp.executeAs !== 'USER_DEPLOYING') throw new Error('executeAs must be USER_DEPLOYING — see gateway/AgentApi.gs header comment for why');
  if (manifest.webapp.access !== 'ANYONE_ANONYMOUS')
    throw new Error('access should be ANYONE_ANONYMOUS — outbound Bearer tokens carrying restricted Gmail scopes were rejected by this Workspace even for ANYONE (requires a Google account); see gateway/AgentApi.gs header comment');
  const gmailScopes = (manifest.oauthScopes || []).filter(s => s.includes('gmail'));
  if (gmailScopes.length) throw new Error('gateway should never need gmail.* scopes: ' + gmailScopes.join(', '));
});

check('registerSender is guarded by SENDER_POOL — required since gateway/ has zero Google auth layer (ANYONE_ANONYMOUS)', () => {
  const src = readFileSync('gateway/AgentApi.gs', 'utf8');
  if (!/SENDER_POOL\.some\(/.test(src)) throw new Error('registerSender does not check the caller\'s email against SENDER_POOL before allowing registration');
});

check('agent/CentralClient.gs sends no Authorization header to the gateway (confirmed empirically required — see file header)', () => {
  const src = stripComments_(readFileSync('agent/CentralClient.gs', 'utf8'));
  if (/Authorization/.test(src)) throw new Error('an Authorization header reappeared in callCentral_ — this was confirmed to break the call, see the file\'s header comment before re-adding it');
});

check('admin/Code.gs no longer handles agent traffic (doPost moved to gateway/)', () => {
  const src = readFileSync('admin/Code.gs', 'utf8');
  if (/function doPost/.test(src)) throw new Error('doPost found in admin/Code.gs — should live only in gateway/Code.gs now');
});

check('gateway/ never references GmailApp or MailApp', () => {
  const src = stripComments_(allSource('gateway'));
  if (/\bGmailApp\b|\bMailApp\b/.test(src)) throw new Error('forbidden API referenced');
});

check('Signals tab schema has no body/snippet column', () => {
  const schemaSrc = readFileSync('admin/Store.gs', 'utf8');
  if (/snippet|body/i.test(schemaSrc.match(/Signals:\s*\[[^\]]*\]/)?.[0] || ''))
    throw new Error('body-shaped column found in Signals schema');
});

/**
 * Extracts top-level `function name(...) { ... }` blocks via brace counting
 * (regex alone can't handle nested braces reliably). Good enough for the
 * flat, non-nested-class .gs files this codebase uses.
 */
function extractFunctions_(src) {
  const fns = [];
  const re = /function\s+(\w+)\s*\([^)]*\)\s*\{/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    while (depth > 0 && i < src.length) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') depth--;
      i++;
    }
    fns.push({ name: m[1], body: src.slice(start, i - 1) });
  }
  return fns;
}

// The ONLY public functions a self-serve member may call. Adding one means editing this list on purpose, in a
// change somebody reads — every other public function must demand an admin. Each of these must also limit itself
// to what is the member's own (the behavioural tests below pin that for the ones that take an id).
const MEMBER_FUNCTIONS = ['getBootstrap', 'getHomeModel', 'listCampaignRequests', 'importHtmlUpload', 'createListFromCsv', 'createListFromFile',
  'listSummary', 'verifyListWithReoon', 'listSavedLists', 'archiveList', 'estimateForSelection', 'previewDraftContent', 'reviewDraft',
  'startAutoCampaign', 'stopAutoCampaign', 'listAutoCampaigns', 'releaseCanary', 'nudgeApproval', 'logMeeting', 'manuallySuppressBulk',
  'listAvailableSenders', 'inspectRequestLinks', 'importListFromRequest', 'importCopyFromRequest', 'followUpOptions', 'createFollowUpList',
  'campaignResults', 'exportCampaignCsv'];
const GUARD_EXEMPT = new Set(['doGet', 'approveCampaignAsExec']);
function publicAdminFunctions_() {
  const adminFiles = readdirSync('admin').filter(f => f.endsWith('.gs'));
  return extractFunctions_(adminFiles.map(f => readFileSync(`admin/${f}`, 'utf8')).join('\n')).filter(f => !f.name.endsWith('_'));
}

check('every public admin function demands an admin — except the pinned member list, which demands at least a member', () => {
  // doGet does its own check before any other code runs; approveCampaignAsExec is exec-gated. The sender-facing API
  // lives in gateway/ (requireSender_). Comments are stripped so "// requireAdmin_(" cannot satisfy a guard.
  const bad = [];
  publicAdminFunctions_().forEach(f => {
    if (GUARD_EXEMPT.has(f.name)) return;
    const body = stripComments_(f.body);
    const admin = body.includes('requireAdmin_(');
    const member = body.includes('requireMember_(') || body.includes('requireListAccess_(');
    if (MEMBER_FUNCTIONS.includes(f.name)) { if (!member) bad.push(f.name + ' is on the member list but has no member guard'); }
    else if (member) bad.push(f.name + ' lets members in but is not on the pinned MEMBER_FUNCTIONS list');
    else if (!admin) bad.push(f.name + ' has no guard');
  });
  const present = new Set(publicAdminFunctions_().map(f => f.name));
  MEMBER_FUNCTIONS.forEach(n => { if (!present.has(n)) bad.push(n + ' is pinned as a member function but no longer exists'); });
  if (bad.length) throw new Error(bad.join('; '));
});

check('no project bundle references a name it does not define (ESLint no-undef, per bundle)', () => {
  // Each Apps Script project is ONE flat global scope assembled by COPYING files
  // (scripts/sync-shared.sh), so a name that exists in another project — or that
  // no longer exists at all — looks fine in review and throws ReferenceError at
  // runtime. new Function() parses without resolving names, so it cannot see it.
  // Two real incidents: the gateway read TEST_CAMPAIGN_STATUS (defined only in
  // admin/), and v0.16.4 left `senderRow` in use after removing its declaration —
  // an earlier regex version of this check only knew CONSTANTS and helper_()
  // calls, so it passed on the second. This is the full rule, on every file.
  //
  // Built from the canonical sources, not the synced copies, so it does not depend
  // on sync-shared.sh having been run.
  const files = (d) => readdirSync(d).filter(f => f.endsWith('.gs')).map(f => `${d}/${f}`);
  const shared = files('shared');
  const bundles = {
    admin: [...files('admin'), ...shared],
    agent: [...files('agent'), ...shared],
    gateway: [...files('gateway').filter(f => f !== 'gateway/Store.gs'), ...shared, 'admin/Store.gs'],
  };
  // Apps Script services and runtime objects available to every project.
  const APPS_SCRIPT = ['SpreadsheetApp', 'Utilities', 'LockService', 'Session', 'MailApp', 'ScriptApp', 'PropertiesService',
    'CacheService', 'UrlFetchApp', 'ContentService', 'HtmlService', 'Logger', 'console', 'GmailApp', 'DriveApp', 'CalendarApp', 'XmlService'];
  const linter = new Linter();
  const problems = [];
  Object.entries(bundles).forEach(([name, list]) => {
    const sources = list.map(f => [f, readFileSync(f, 'utf8')]);
    // Every name declared at the top level of ANY file in the bundle is a global to all of them.
    const globals = {};
    APPS_SCRIPT.forEach(g => { globals[g] = 'readonly'; });
    sources.forEach(([, src]) => {
      for (const m of src.matchAll(/^(?:function\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*))/gm)) {
        globals[m[1] || m[2]] = 'readonly';
      }
    });
    sources.forEach(([file, src]) => {
      const msgs = linter.verify(src, [{
        files: ['**/*.gs'],
        languageOptions: { ecmaVersion: 2022, sourceType: 'script', globals },
        rules: { 'no-undef': 'error' },
      }], file);
      msgs.forEach(m => problems.push(`${name}: ${file}:${m.line} ${m.fatal ? 'PARSE ERROR ' : ''}${m.message}`));
    });
  });
  if (problems.length) throw new Error(problems.slice(0, 12).join(' | ') + (problems.length > 12 ? ` … +${problems.length - 12} more` : ''));
});
check('editing a draft clears the sender approval, and launch needs preflight_passed', () => {
  // The gateway lets a sender approve a DRAFT. If an edit kept that approval, an
  // exec could approve v1, an operator rewrite the body, and the launch gate
  // would honour an approval for content the exec never saw.
  const camp = readFileSync('admin/Campaign.gs', 'utf8');
  const save = camp.match(/function saveCampaignDraft[\s\S]*?\n\}/);
  if (!save || !/exec_approved_by:\s*''/.test(save[0]) || !/exec_approved_at:\s*''/.test(save[0]))
    throw new Error('saveCampaignDraft does not clear exec_approved_by/at');
  const gate = readFileSync('admin/Schedule.gs', 'utf8').match(/function assertLaunchGatesClear_[\s\S]*?\n\}/);
  if (!gate || !/CAMPAIGN_STATUS\.preflight_passed/.test(gate[0]))
    throw new Error('assertLaunchGatesClear_ does not require preflight_passed');
  const seed = camp.match(/function markSeedPassed_[\s\S]*?\n\}/);
  if (!seed || !/transitionCampaign_\(/.test(seed[0]))
    throw new Error('markSeedPassed_ writes status directly instead of through transitionCampaign_');
});
check('a send that went out is never reported as failed, and reports are bound to their sender', () => {
  const sender = readFileSync('agent/Sender.gs', 'utf8');
  const job = sender.match(/function processJob_[\s\S]*?\n\}/);
  if (!job) throw new Error('processJob_ not found');
  // reportFailed must be reachable only from the catch around the SEND, not from
  // a catch that also wraps reportSent.
  const sendIdx = job[0].indexOf('sendMessage_(');
  const reportSentIdx = job[0].indexOf("callCentral_('reportSent'");
  const failedIdx = job[0].indexOf("callCentral_('reportFailed'");
  if (sendIdx < 0 || reportSentIdx < 0 || failedIdx < 0) throw new Error('processJob_ no longer has send/reportSent/reportFailed');
  if (!(failedIdx < reportSentIdx))
    throw new Error('reportFailed comes after reportSent — a failed report would mark a delivered send as failed');
  if (!/UNREPORTED_SENDS/.test(sender))
    throw new Error('no stash for sends whose report failed — the retry would send the mail twice');
  const gw = readFileSync('gateway/AgentApi.gs', 'utf8');
  ['reportSent', 'reportFailed'].forEach(function (fn) {
    const body = gw.match(new RegExp('function ' + fn + '[\\s\\S]*?\\n\\}'));
    if (!body || !/q\.sender_email\s*!==\s*email/.test(body[0]))
      throw new Error(fn + ' does not check the queue row belongs to the calling sender');
  });
});
check('pollDueJobs filters ineligible rows before applying the allowance', () => {
  const poll = readFileSync('gateway/AgentApi.gs', 'utf8').match(/function pollDueJobs[\s\S]*?\n\}/);
  if (!poll) throw new Error('pollDueJobs not found');
  if (/prospects\.slice\(0,\s*allowance\)/.test(poll[0]))
    throw new Error('pollDueJobs slices to the allowance before eligibility — dropped rows would starve the queue');
  if (!/hydrateDueJob_\(/.test(poll[0]) || !/prospectsTaken\s*>=\s*prospectLimit/.test(poll[0])
    || !/prospectLimit\s*=\s*Math\.min\(allowance,/.test(poll[0]))
    throw new Error('pollDueJobs does not apply the allowance to eligible rows');
});
check('campaign HTML is never rendered unsandboxed, and row buttons carry no inline handlers built from data', () => {
  // Campaign HTML is operator-authored. In an unsandboxed div or iframe it runs
  // script on a page that can call decideMyCampaign / admin functions.
  const dash = readFileSync('agent/ui/Dashboard.html', 'utf8');
  if (/class="body-preview">'\s*\+\s*c\.html/.test(dash) || !/<iframe class="body-preview" sandbox srcdoc=/.test(dash))
    throw new Error('Dashboard renders campaign HTML outside a sandboxed iframe');
  if (!/id="previewFrame"[^>]*\bsandbox\b/.test(readFileSync('admin/ui/Compose.html', 'utf8')))
    throw new Error('the console preview iframe is not sandboxed');
  // Entities are decoded before inline JS runs, so escaping cannot make an
  // onclick built from data safe — it has to be a data-* attribute.
  ['admin/ui/Index.html', 'agent/ui/Dashboard.html'].forEach(function (f) {
    const src = readFileSync(f, 'utf8');
    if (/onclick=\\?"[^"]*\(\\?'' \+ esc\(/.test(src.replace(/\s+/g, ' ')) || /onclick="\w+\(\\'/.test(src))
      throw new Error(f + ' builds an inline onclick from data');
  });
});
check('admin/ may send mail only through MailApp, with the send-only scope, and only to a stored request\'s delegator', () => {
  // The console emails approval invites. That must never widen into a way to
  // read mail (README hard rule 1) or into a general mail-out.
  const manifest = JSON.parse(readFileSync('admin/appsscript.json', 'utf8'));
  const scopes = manifest.oauthScopes || [];
  const adminSrc = readdirSync('admin').filter(f => f.endsWith('.gs'))
    .map(f => stripComments_(readFileSync(`admin/${f}`, 'utf8'))).join('\n');
  if (/\bGmailApp\b/.test(adminSrc) || /mail\.google\.com/.test(adminSrc + JSON.stringify(scopes)))
    throw new Error('admin/ references GmailApp or the full mail.google.com scope');
  const readScopes = scopes.filter(s => /gmail\.(readonly|modify|compose|metadata)/.test(s));
  if (readScopes.length) throw new Error('admin/ declares a mail-reading scope: ' + readScopes.join(', '));
  if (/\bMailApp\b/.test(adminSrc) && !scopes.includes('https://www.googleapis.com/auth/script.send_mail'))
    throw new Error('admin/ calls MailApp but script.send_mail is not declared');
  const fn = adminSrc.match(/function emailDelegationInvite[\s\S]*?\n\}/);
  if (!fn) throw new Error('emailDelegationInvite not found');
  if (!/row\.delegator_email/.test(fn[0]) || /to:\s*(delegatorEmail|email|params|input)\b/.test(fn[0]))
    throw new Error('emailDelegationInvite must address the stored request\'s delegator, never a caller-supplied address');
  if (!/status\s*!==\s*'pending'/.test(fn[0])) throw new Error('emailDelegationInvite does not require a pending request');
  if (!/CacheService/.test(fn[0])) throw new Error('emailDelegationInvite has no resend throttle');
});
check('tracking: per-campaign flags, safe defaults, and a pixel host that can differ from the link host', () => {
  const ctx = vm.createContext({ Utilities: { getUuid: () => 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' } });
  ['shared/Config.gs', 'shared/Tracking.gs'].forEach(f => vm.runInContext(readFileSync(f, 'utf8'), ctx));
  const run = (code) => vm.runInContext(code, ctx);
  // A campaign created before the columns existed must not silently lose opens.
  const blank = run('campaignTracking_({})');
  if (blank.opens !== true || blank.clicks !== false)
    throw new Error('defaults must be opens ON, clicks OFF — got ' + JSON.stringify(blank));
  const off = run("campaignTracking_({ track_opens: 'FALSE', track_clicks: 'TRUE' })");
  if (off.opens !== false || off.clicks !== true) throw new Error('Sheet booleans (strings) are not read correctly: ' + JSON.stringify(off));

  const id = 'a'.repeat(32);
  const html = '<html><body><a href="https://example.com/x">x</a></body></html>';
  const withPixelHost = run(`applyTracking_(${JSON.stringify(html)}, '${id}', 'https://gw.example/exec', `
    + "{ trackOpens: true, trackClicks: false, pixelBaseUrl: 'https://t.example.com/o.gif' })");
  if (!new RegExp(`src="https://t\\.example\\.com/[a-z]/${id}(/[a-z0-9-]+)?\\.(gif|png)"`).test(withPixelHost)) throw new Error('pixel is not served from the configured host');
  const viaGateway = run(`applyTracking_(${JSON.stringify(html)}, '${id}', 'https://gw.example/exec', { trackOpens: true, trackClicks: false })`);
  if (!viaGateway.includes('https://gw.example/exec?px=' + id)) throw new Error('with no pixel host the pixel must keep the ?px= shape the gateway reads');
  if (!withPixelHost.includes('href="https://example.com/x"')) throw new Error('links were rewritten although click tracking is off');
  const both = run(`applyTracking_(${JSON.stringify(html)}, '${id}', 'https://gw.example/exec', `
    + "{ trackOpens: true, trackClicks: true, pixelBaseUrl: 'https://t.example.com/o.gif' })");
  if (!both.includes('https://gw.example/exec?ln=' + id)) throw new Error('links must still go through the gateway when clicks are tracked');
  const none = run(`applyTracking_(${JSON.stringify(html)}, '${id}', 'https://gw.example/exec', { trackOpens: false, trackClicks: false })`);
  if (none !== html) throw new Error('with both off the html must be returned untouched');

  // A tracking host is optional and must be https with no query string.
  const base = readFileSync('shared/Config.gs', 'utf8').match(/const TRACKING_PIXEL_BASE\s*=\s*'([^']*)'/);
  if (!base) throw new Error('TRACKING_PIXEL_BASE not found');
  if (base[1] && !/^https:\/\/[^?#\s]+$/.test(base[1])) throw new Error('TRACKING_PIXEL_BASE must be https with no query string');
  // The Worker must answer with a real GIF and only relay well-formed ids.
  const w = readFileSync('tracking-relay/server.mjs', 'utf8');
  if (!/image\/gif/.test(w) || !/\[0-9a-f\]\{32\}/.test(w)) throw new Error('tracking-relay must serve image/gif and validate the id');
});
check('the email shell is a plain, left-aligned message — not a centred newsletter column — and preheader/body survive it', () => {
  const ctx = loadSharedRenderer_();
  const out = ctx.render_('<p>Hi {{firstName}}</p>', { first_name: 'Sam', custom: {} }, {}, { preheader: 'Preview line' });
  const h = out.html;
  if (!/lang="en"/.test(h)) throw new Error('no lang attribute');
  if (/max-width\s*:\s*600|<table|align="center"|margin:0 auto|mis-pad|background-color/i.test(h)) throw new Error('the shell is a designed column again — it should read like typed mail');
  if (!/font-family:Arial/.test(h) || !/font-size:14px/.test(h)) throw new Error('body type should be ordinary 14px sans-serif');
  if (!/x-apple-disable-message-reformatting/.test(h)) throw new Error('missing the Apple reformatting guard');
  if (!/Hi Sam/.test(h) || !/Preview line/.test(h)) throw new Error('body or preheader missing from the shell');
  if (h.indexOf('Preview line') > h.indexOf('Hi Sam')) throw new Error('the hidden preheader must come first in the body');
  if (/Preview line/.test(out.text)) throw new Error('preheader leaked into the plain-text part');
});
check('preflight blocks unfilled template placeholders and keeps inbox-quality lint advisory', () => {
  const pre = readFileSync('admin/Preflight.gs', 'utf8');
  const m = pre.match(/template_placeholders_filled/g) || [];
  if (m.length < 2) throw new Error('placeholder check must both fail and pass');
  if (!/fail\('template_placeholders_filled'/.test(pre)) throw new Error('leftover [[…]] must be a blocking failure');
  ['subject_quality', 'preheader_present', 'body_length'].forEach(function (n) {
    const re = new RegExp("name: '" + n + "'[\\s\\S]{0,700}blocking: false");
    if (!re.test(pre)) throw new Error(n + ' must be advisory (blocking: false)');
  });
});
check('bulk invites go through the single-request path and are capped', () => {
  const src = readFileSync('admin/Delegation.gs', 'utf8');
  const fn = src.match(/function requestDelegationsBulk[\s\S]*?\n\}/);
  if (!fn) throw new Error('requestDelegationsBulk not found');
  if (!/requireAdmin_\(\)/.test(fn[0])) throw new Error('not admin-gated');
  if (!/requestDelegation\(/.test(fn[0])) throw new Error('bulk must reuse requestDelegation so every per-request rule applies');
  if (/appendRow_|updateRow_/.test(fn[0])) throw new Error('bulk writes rows itself instead of through requestDelegation');
  if (!/BULK_INVITE_MAX/.test(fn[0]) || !/getRemainingDailyQuota/.test(fn[0])) throw new Error('bulk has no size cap or mail-quota check');
  if (!/emailDelegationInvite\([^)]*true/.test(fn[0])) throw new Error('bulk should skip the per-invite cc copy');
});
check('HTML upload keeps the body, drops what must not ship, and warns about what will not survive email', () => {
  const ctx = vm.createContext({});
  vm.runInContext(readFileSync('shared/HtmlImport.gs', 'utf8'), ctx);
  const doc = '﻿<!DOCTYPE html><html><head><title>t</title><meta charset="utf-8">'
    + '<style>.x{color:red}</style><script>alert(1)</script></head>'
    + '<body onload="steal()" style="margin:0"><table width="800"><tr><td style="padding:8px">'
    + '<p onclick="x()">Hi {{firstName}}</p><a href="javascript:evil()">a</a>'
    + '<a href="https://example.com/b">b</a><img src="https://e.com/i.png">'
    + '<iframe src="https://e.com"></iframe><form><input name="q"></form>'
    + '<script>alert(2)</script></td></tr></table></body></html>';
  const out = ctx.importEmailHtml_(doc);
  const f = out.fragment;
  ['<html', '<head', '<body', '<title', '<style', '<script', '<iframe', '<form', '<input', 'onclick', 'onload', 'javascript:', 'alert(']
    .forEach(function (bad) { if (f.toLowerCase().includes(bad)) throw new Error('survived cleaning: ' + bad); });
  if (!f.includes('Hi {{firstName}}') || !f.includes('padding:8px') || !f.includes('https://example.com/b'))
    throw new Error('lost real body content or inline styles: ' + f.slice(0, 120));
  const w = out.warnings.join(' | ');
  ['<style> block', '800px', '1 image', '{{unsubscribe}}'].forEach(function (needle) {
    if (!w.includes(needle)) throw new Error('missing warning about ' + needle + ' — got: ' + w);
  });
  // A bare fragment passes through unchanged, and an empty result is reported, not hidden.
  if (ctx.importEmailHtml_('<p>Hi</p>').fragment !== '<p>Hi</p>') throw new Error('a plain fragment was altered');
  if (!ctx.importEmailHtml_('<script>x</script>').warnings.join(' ').includes('Nothing was left'))
    throw new Error('an all-script file did not warn that nothing was left');
});
check('campaign requests: rows from the real form become drafts, and nothing here writes', () => {
  const ctx = vm.createContext({});
  vm.runInContext(readFileSync('admin/Requests.gs', 'utf8'), ctx);
  const headers = ['Timestamp', 'Email Address', 'Your name', 'Your team', 'Product / business line', 'Channel',
    'Target market / geography', 'What do you want this campaign to achieve?', 'Where are you at right now?',
    'Contact list link(s)', 'Email copy / HTML', 'Preferred sender (optional)', 'Ideal launch date (optional)',
    'Anything else we should know? (optional)', 'Ideal launch date (optional)'];
  // The form repeats a question per path; the later copy must not shadow the first non-empty one.
  const dupe = ctx.requestRowToObject_(['A', 'B', 'A'], ['', 'x', 'later']);
  if (dupe.A !== 'later' || dupe.B !== 'x') throw new Error('duplicate headers should take the first non-empty value: ' + JSON.stringify(dupe));

  // Mimi's real row: a subject line and a Drive link, no pasted copy.
  const mimi = ['11/19/2026 16:01:31', 'mimi.ralph@moveinsync.com', 'Mimi', 'Marketing', 'MoveInSync (MIS)', 'Email',
    'India - Cold & TAM', 'Reactivation/Awareness - 1491 contacts', 'I have everything ready (contacts + messaging)',
    'https://drive.google.com/open?id=1czr0BR2L8P5QAwhPI0crRv5tDU1otHNH',
    'Subject Line: Your Enterprise Runs on AI. With MoveInSync, Your Commute Can Too.\n\nhttps://drive.google.com/file/d/1z1JJvS1caJeyQKhl3tiDGGZoMjvKwJxK/view?usp=drive_link',
    '', '', 'Pls send today', '11/19/2026'];
  const senders = [{ email: 'vyom.chopra@moveinsync.com', display_name: 'Vyom Chopra' }];
  const r = ctx.normalizeRequest_(ctx.requestRowToObject_(headers, mimi), senders);
  if (r.ref !== '11/19/2026 16:01:31|mimi.ralph@moveinsync.com') throw new Error('unstable request ref: ' + r.ref);
  if (!r.emailChannel || !r.ready) throw new Error('an Email / "everything ready" request was mis-classified');
  if (r.contactLinks.length !== 1 || r.copyLinks.length !== 1) throw new Error('Drive links were not extracted');
  if (r.draft.subject !== 'Your Enterprise Runs on AI. With MoveInSync, Your Commute Can Too.') throw new Error('subject line not extracted: ' + r.draft.subject);
  if (r.draft.body !== '') throw new Error('a subject + link must not become a body');
  if (!/India - Cold & TAM/.test(r.draft.name)) throw new Error('campaign name should carry the market: ' + r.draft.name);
  if (r.launchDate !== '11/19/2026') throw new Error('launch date lost');

  // A LinkedIn-only request is flagged so nobody emails off it by accident.
  const li = ctx.normalizeRequest_(ctx.requestRowToObject_(headers, ['11/11/2026 12:35:58', 'Vyom2724@gmail.com', 'vy', 'Marketing',
    'MoveInSync (MIS)', 'LinkedIn', 'usa', 'book calls.', 'I only have an idea - I need help shaping it', '', 'hi']), senders);
  if (li.emailChannel) throw new Error('a LinkedIn-only request was treated as an email request');
  if (li.ready) throw new Error('"only an idea" was treated as ready');

  // Pasted copy becomes escaped paragraphs with an unsubscribe line; markup in it must not survive as markup.
  const body = ctx.copyToDraftBody_('Hello team,\n\nWe run <b>commute</b> programmes & more.\nSecond line.');
  if (!body.includes('{{unsubscribe}}') || !body.includes('&lt;b&gt;commute&lt;/b&gt; programmes &amp; more.<br>Second line.'))
    throw new Error('pasted copy was not escaped into paragraphs: ' + body);

  if (ctx.matchPreferredSender_('Vyom Chopra please', senders) !== 'vyom.chopra@moveinsync.com') throw new Error('preferred sender not matched by name');
  if (ctx.matchPreferredSender_('someone else', senders) !== '') throw new Error('matched a sender it should not have');

  // Read-only by construction.
  const src = readFileSync('admin/Requests.gs', 'utf8');
  if (/\.(?:setValue|setValues|appendRow|deleteRow|clear)\(/.test(src) || /appendRow_|updateRow_/.test(src.replace(/\/\*[\s\S]*?\*\//g, '')))
    throw new Error('Requests.gs writes — it must only read the request sheet');
  if (/DriveApp|UrlFetchApp/.test(src.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '')))
    throw new Error('Requests.gs must not fetch Drive files (that would need a broad Drive scope)');
  if (!/function readExternalTab_/.test(readFileSync('admin/Store.gs', 'utf8'))) throw new Error('external reads must live in Store.gs');
});
check('launch runs for real against a fake Sheet: canary, release, and every send lands in India business hours', () => {
  // The real Store.gs, Campaign.gs, Schedule.gs and Preflight.gs, executed — not pattern-matched.
  const app = createFakeApps();
  app.bootstrap();
  const SENDER = 'vyom.chopra@moveinsync.com';
  const now = new Date();
  app.insert('Senders', [{ email: SENDER, display_name: 'Vyom Chopra', status: 'active',
    ramp_start_date: new Date(Date.now() - 30 * 864e5), timezone: 'Asia/Kolkata', last_heartbeat: now, sends_expire_at: '' }]);
  app.insert('Delegations', [{ id: 'dg1', requested_by: SENDER, delegator_email: SENDER, status: 'approved',
    approval_mode: 'blanket', days_requested: 14, days_approved: 14 }]);
  app.insert('Campaigns', [{ id: 'c1', name: 'T', status: 'preflight_passed', subject: 'Quick question, {{firstName}}',
    preheader: 'A short thought', body_source: '<p>Hi {{firstName}},</p><p>Not relevant? Write to {{unsubscribe}}.</p>',
    sender_pool: SENDER, tz_mode: 'sender', send_window: '9:00-17:00', created_by: SENDER, created_at: now, seed_passed_at: now }]);
  app.insert('Recipients', Array.from({ length: 50 }, (_, i) => ({ id: 'r' + i, campaign_id: 'c1', email: `p${i}@example.com`,
    first_name: 'P' + i, last_name: 'X', company: 'Co', title: 'T', assigned_sender: SENDER, status: 'queued', custom: {} })));

  app.call('launchCampaignCanary', 'c1');
  let queue = app.rows('Queue');
  if (queue.length !== 5) throw new Error('canary should schedule 5, scheduled ' + queue.length);
  if (app.rows('Campaigns')[0].status !== 'canary') throw new Error('campaign not in canary: ' + app.rows('Campaigns')[0].status);

  app.call('releaseCanary', 'c1');
  queue = app.rows('Queue');
  if (queue.length !== 50) throw new Error('release should leave 50 queued sends, got ' + queue.length);
  if (new Set(queue.map((q) => q.id)).size !== 50) throw new Error('duplicate Queue ids');
  if (app.rows('Campaigns')[0].status !== 'running') throw new Error('campaign not running after release');
  if (app.rows('Recipients').some((r) => r.status !== 'scheduled')) throw new Error('some recipients were not marked scheduled');

  // "As per stipulated times, like India": weekdays only, 09:00-17:00 IST, never above the daily cap.
  const perDay = {};
  queue.forEach((q) => {
    const d = new Date(q.due_at_utc);
    const ist = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'short', hour: '2-digit', minute: '2-digit',
      year: 'numeric', month: '2-digit', day: '2-digit', hour12: false }).formatToParts(d)
      .reduce((a, x) => { a[x.type] = x.value; return a; }, {});
    if (['Sat', 'Sun'].includes(ist.weekday)) throw new Error('a send is scheduled for ' + ist.weekday);
    const h = Number(ist.hour === '24' ? 0 : ist.hour);
    if (h < 9 || h >= 17) throw new Error(`a send is scheduled for ${ist.hour}:${ist.minute} IST, outside 09:00-17:00`);
    const day = `${ist.year}-${ist.month}-${ist.day}`;
    perDay[day] = (perDay[day] || 0) + 1;
  });
  const worst = Math.max(...Object.values(perDay));
  if (worst > 20) throw new Error('more than 20 sends scheduled on one day for one sender: ' + worst);
  if (Object.keys(perDay).length < 3) throw new Error('50 recipients at <=20/day should span at least 3 days, spans ' + Object.keys(perDay).length);
});
check('the fake store is faithful where it matters: the script lock is not re-entrant', () => {
  const app = createFakeApps();
  app.bootstrap();
  let threw = false;
  try { app.call('withLock_', () => app.call('withLock_', () => 1)); } catch (e) { threw = /store lock/.test(e.message); }
  if (!threw) throw new Error('nested withLock_ succeeded — the fake no longer models a non-re-entrant lock');
});
// Seeds a fake Sheet with one active, approved sender and an empty campaign, ready to import into.
function seededCampaign_(senders) {
  const app = createFakeApps();
  app.bootstrap();
  const pool = senders || ['vyom.chopra@moveinsync.com'];
  const now = new Date();
  pool.forEach((email, i) => {
    app.insert('Senders', [{ email, display_name: 'S' + i, status: 'active', ramp_start_date: new Date(Date.now() - 30 * 864e5),
      timezone: 'Asia/Kolkata', last_heartbeat: now, sends_expire_at: '' }]);
    app.insert('Delegations', [{ id: 'dg' + i, requested_by: pool[0], delegator_email: email, status: 'approved',
      approval_mode: 'blanket', days_requested: 14, days_approved: 14 }]);
  });
  app.insert('Campaigns', [{ id: 'c1', name: 'T', status: 'draft', subject: 'Hi {{firstName}}', preheader: 'x',
    body_source: '<p>Hi {{firstName}},</p><p>Write to {{unsubscribe}} to stop.</p>', sender_pool: pool.join(','),
    tz_mode: 'sender', send_window: '9:00-17:00', created_by: pool[0], created_at: now }]);
  return app;
}
const bigCsv_ = (n) => 'Email,First Name,Company Name,Job Title\n'
  + Array.from({ length: n }, (_, i) => `person${i}@example.com,P${i},Co${i},Head of Ops`).join('\n');

check('import: standard column names are understood, suppressed/duplicate/invalid rows are rejected, custom fields survive', () => {
  const app = seededCampaign_();
  app.insert('Suppression', [{ email: 'gone@example.com', reason: 'unsubscribe', source: 't', added_at: new Date() }]);
  const csv = 'Email,First Name,Company Name,Job Title,Region\n'
    + 'ok@example.com,Asha,Acme,CTO,South\n'
    + 'OK@example.com,Dup,Acme,CTO,South\n'
    + 'gone@example.com,Gone,Acme,CTO,South\n'
    + 'not-an-email,Bad,Acme,CTO,South\n';
  const r = app.call('importRecipientsCsv', 'c1', csv);
  if (r.imported !== 1 || r.duplicates !== 1 || r.suppressed !== 1 || r.invalid !== 1)
    throw new Error('wrong counts: ' + JSON.stringify(r));
  const row = app.rows('Recipients')[0];
  if (row.first_name !== 'Asha' || row.company !== 'Acme' || row.title !== 'CTO') throw new Error('aliased columns were not mapped: ' + JSON.stringify(row));
  if (row.custom.Region !== 'South') throw new Error('a custom column did not survive: ' + JSON.stringify(row.custom));
  if (row.assigned_sender !== 'vyom.chopra@moveinsync.com') throw new Error('sender not assigned');
});
check('scale: importing and scheduling 1,500 people costs a fixed handful of Sheet operations, not one set per person', () => {
  const app = seededCampaign_(['a@moveinsync.com', 'b@moveinsync.com', 'c@moveinsync.com', 'd@moveinsync.com']);
  app.resetStats();
  const r = app.call('importRecipientsCsv', 'c1', bigCsv_(1500));
  if (r.imported !== 1500) throw new Error('imported ' + r.imported + ' of 1500: ' + JSON.stringify(r.invalidRows.slice(0, 2)));
  const imp = { ...app.stats };
  // Per-row cost would be >= 1,500 appends. Allow a generous constant.
  if (imp.appends > 20 || imp.reads > 40 || imp.writes > 20 || imp.opens > 60 || imp.locks > 5)
    throw new Error('import cost grew with list size: ' + JSON.stringify({ ...imp, mail: undefined }));
  // sticky assignment spreads people over all four senders
  const per = {};
  app.rows('Recipients').forEach((x) => { per[x.assigned_sender] = (per[x.assigned_sender] || 0) + 1; });
  if (Object.keys(per).length !== 4 || Math.min(...Object.values(per)) < 200)
    throw new Error('list was not spread across the four senders: ' + JSON.stringify(per));

  app.insert('Campaigns', []); // no-op, keeps symmetry
  const c = app.rows('Campaigns')[0];
  app.call('updateRow_', 'Campaigns', 'c1', { status: 'preflight_passed', seed_passed_at: new Date() });
  app.resetStats();
  app.call('launchCampaignCanary', 'c1');
  app.call('releaseCanary', 'c1');
  const s = app.stats;
  if (s.appends > 20 || s.writes > 40 || s.reads > 80 || s.opens > 120 || s.locks > 20)
    throw new Error('scheduling cost grew with list size: ' + JSON.stringify({ ...s, mail: undefined }));
  const q = app.rows('Queue');
  if (q.length !== 1500 || new Set(q.map((x) => x.id)).size !== 1500) throw new Error('Queue should hold 1500 unique rows, has ' + q.length);
  if (app.rows('Recipients').some((x) => x.status !== 'scheduled')) throw new Error('not every recipient was marked scheduled');
  const days = new Set(q.map((x) => x.due_at_utc.slice(0, 10))).size;
  if (days < 15) throw new Error('1,500 people over 4 senders at <=20/day each should take about 19 business days, took ' + days);
});
check('scheduling is idempotent: running it again after a partial write adds no duplicate Queue rows', () => {
  const app = seededCampaign_();
  app.call('importRecipientsCsv', 'c1', bigCsv_(30));
  app.call('updateRow_', 'Campaigns', 'c1', { status: 'preflight_passed', seed_passed_at: new Date() });
  app.call('launchCampaignCanary', 'c1');
  // Simulate a crash after the Queue write but before Recipients were updated: put them back to 'queued'.
  const rec = app.rows('Recipients').filter((x) => x.status === 'scheduled');
  rec.forEach((x) => app.call('updateRow_', 'Recipients', x.id, { status: 'queued' }));
  app.call('updateRow_', 'Campaigns', 'c1', { status: 'preflight_passed' });
  app.call('launchCampaignCanary', 'c1'); // picks the same first 5 again
  const ids = app.rows('Queue').map((x) => x.id);
  if (new Set(ids).size !== ids.length) throw new Error('duplicate Queue ids after a retry: ' + ids.join(','));
});
check('verification: 1,500 addresses are checked in batches with one write per chunk, and a second run carries on', () => {
  const app = seededCampaign_();
  app.call('importRecipientsCsv', 'c1', bigCsv_(300));
  app.state.props.set('REOON_API_KEY', 'test-key'); app.state.props.set('REOON_ENABLED', 'true');
  // Reoon stand-in: even-numbered people are safe, the rest invalid.
  app.sandbox.UrlFetchApp = {
    fetchAll: (reqs) => reqs.map((r) => {
      const n = Number(decodeURIComponent(r.url).match(/person(\d+)@/)[1]);
      return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ status: n % 2 === 0 ? 'safe' : 'invalid' }) };
    }),
  };
  app.resetStats();
  const r = app.call('verifyRecipientsWithReoon', 'c1');
  if (r.checked !== 300 || r.remaining !== 0) throw new Error('did not check everyone: ' + JSON.stringify(r));
  if (r.buckets.safe !== 150 || r.buckets.invalid !== 150) throw new Error('wrong bucket counts: ' + JSON.stringify(r.buckets));
  // 300 people = 4 chunks of 90: a handful of writes, not 300.
  if (app.stats.writes > 12 || app.stats.locks > 12) throw new Error('verification wrote per person: ' + JSON.stringify({ ...app.stats, mail: undefined }));
  const rec = app.rows('Recipients');
  if (rec.some((x) => !x.verify_status)) throw new Error('some recipients have no verify_status');
  // Nothing left, so a second run is a no-op rather than re-checking (and re-billing) everyone.
  if (app.call('verifyRecipientsWithReoon', 'c1').checked !== 0) throw new Error('a second run re-checked people');
  // And the explicit removal step is batched too.
  app.resetStats();
  const removed = app.call('removeUnverifiable', 'c1', ['invalid']);
  if (removed.removed !== 150) throw new Error('removed ' + removed.removed);
  if (app.stats.writes > 3) throw new Error('removal wrote per person');
  if (app.rows('Recipients').filter((x) => x.status === 'failed').length !== 150) throw new Error('wrong recipients were removed');
});
check('saved lists: upload once, reuse on different campaigns and sender sets, with today\'s opt-outs applied each time', () => {
  const app = seededCampaign_(['a@moveinsync.com', 'b@moveinsync.com']);
  // The tabs do not exist on a Sheet that predates this feature: first use must create them.
  app.tables.delete('Lists'); app.tables.delete('ListMembers');
  const csv = 'Email,First Name,Company Name\nx1@example.com,X1,Co\nx2@example.com,X2,Co\nx2@example.com,Dup,Co\nbad,Bad,Co\nx3@example.com,X3,Co\n';
  const made = app.call('createListFromCsv', 'India Q1', csv, 'q1.csv');
  if (made.saved !== 3 || made.duplicates !== 1 || made.invalid !== 1) throw new Error('wrong save counts: ' + JSON.stringify(made));
  let threw = false;
  try { app.call('createListFromCsv', 'india q1', csv, 'again.csv'); } catch (e) { threw = /already a list/.test(e.message); }
  if (!threw) throw new Error('two active lists share a name');
  const lists = app.call('listSavedLists');
  if (lists.length !== 1 || lists[0].memberCount !== 3) throw new Error('list not reported: ' + JSON.stringify(lists));

  // Campaign c1 has TWO senders; the same list later goes out under ONE different sender.
  const r1 = app.call('attachListToCampaign', made.id, 'c1');
  if (r1.added !== 3) throw new Error('first attach added ' + r1.added);
  const senders1 = new Set(app.rows('Recipients').map((x) => x.assigned_sender));
  if (![...senders1].every((e) => ['a@moveinsync.com', 'b@moveinsync.com'].includes(e))) throw new Error('assigned a sender outside the pool');
  const again = app.call('attachListToCampaign', made.id, 'c1');
  if (again.added !== 0 || again.alreadyOnCampaign !== 3) throw new Error('re-attaching duplicated people: ' + JSON.stringify(again));

  app.insert('Campaigns', [{ id: 'c2', name: 'Second', status: 'draft', subject: 's', body_source: 'b {{unsubscribe}}',
    sender_pool: 'b@moveinsync.com', tz_mode: 'sender', created_by: 'a@moveinsync.com', created_at: new Date() }]);
  app.insert('Suppression', [{ email: 'x3@example.com', reason: 'unsubscribe', source: 'test', added_at: new Date() }]);
  // someone from the list was emailed by campaign c1 already
  app.call('updateRow_', 'Recipients', app.rows('Recipients').find((x) => x.email === 'x1@example.com').id, { status: 'sent' });
  const r2 = app.call('attachListToCampaign', made.id, 'c2');
  if (r2.added !== 2 || r2.suppressed !== 1) throw new Error('opt-out not applied at attach time: ' + JSON.stringify(r2));
  if (r2.previouslyEmailed !== 1) throw new Error('earlier contact not reported: ' + JSON.stringify(r2));
  const c2 = app.rows('Recipients').filter((x) => x.campaign_id === 'c2');
  if (c2.some((x) => x.assigned_sender !== 'b@moveinsync.com')) throw new Error('second campaign did not use ITS sender pool');

  // A launched campaign cannot take new people; an archived list disappears.
  app.call('updateRow_', 'Campaigns', 'c2', { status: 'running' });
  let blocked = false;
  try { app.call('attachListToCampaign', made.id, 'c2'); } catch (e) { blocked = /already launched/.test(e.message); }
  if (!blocked) throw new Error('a launched campaign accepted a list');
  app.call('archiveList', made.id);
  if (app.call('listSavedLists').length !== 0) throw new Error('archived list still shown');
});
check('a list says WHY people are left out: someone who replied is "replied to an earlier campaign", not "asked not to be emailed"', () => {
  const app = seededCampaign_(['a@moveinsync.com']);
  const csv = 'Email\nr1@example.com\nr2@example.com\nu1@example.com\nb1@example.com\nok@example.com\n';
  const made = app.call('createListFromCsv', 'Why list', csv, 'why.csv');
  app.insert('Suppression', [
    { email: 'r1@example.com', reason: 'replied', source: 'reply:sender', added_at: new Date() },
    { email: 'r2@example.com', reason: 'replied', source: 'reply:sender', added_at: new Date() },
    { email: 'u1@example.com', reason: 'unsubscribe', source: 't', added_at: new Date() },
    { email: 'b1@example.com', reason: 'bounce', source: 't', added_at: new Date() },
  ]);
  const sum = app.call('listSummary_', made.id);
  if (sum.sendable !== 1 || sum.suppressed !== 4) throw new Error('repliers must still be held back: ' + JSON.stringify(sum));
  if (sum.skipped.replied !== 2 || sum.skipped.optedOut !== 1 || sum.skipped.bounced !== 1) throw new Error('wrong reasons: ' + JSON.stringify(sum.skipped));
  const text = sum.skippedLines.join(' | ');
  if (!/2 people replied to an earlier campaign/.test(text) || !/1 person asked not to be emailed/.test(text) || !/1 address bounced before/.test(text))
    throw new Error('the reasons are not said plainly: ' + text);
  const att = app.call('attachListToCampaign', made.id, 'c1');
  if (att.added !== 1 || att.skipped.replied !== 2 || !/replied to an earlier campaign/.test(att.skippedLines.join()))
    throw new Error('attach did not report repliers as repliers: ' + JSON.stringify(att));
});
check('the console brings the Sheet up to date once per release, and not again', () => {
  const app = createFakeApps();
  app.bootstrap();
  app.tables.delete('Lists');
  app.tables.get('Campaigns')[0].length = 17; // an old header row, before track_opens/request_ref
  if (app.call('migrateSchemaIfNeeded_') !== true) throw new Error('first call should migrate');
  if (!app.tables.has('Lists')) throw new Error('missing tab was not created');
  if (!app.tables.get('Campaigns')[0].includes('request_ref')) throw new Error('missing header columns were not added');
  app.resetStats();
  if (app.call('migrateSchemaIfNeeded_') !== false) throw new Error('second call re-ran the migration');
  if (app.stats.writes > 0) throw new Error('the no-op path wrote to the Sheet');
});
check('every project loads without a top-level error, in the order Apps Script runs its files', () => {
  // Top-level code runs per file in path order, and shared/ sorts AFTER most project files.
  // A top-level constant that reads another file's constant crashes on load in production
  // (the whole project, not one function) while passing any test that loads shared/ first.
  ['admin', 'gateway', 'agent'].forEach((project) => {
    try { createFakeApps({ project }); }
    catch (e) { throw new Error(project + ' fails to load: ' + e.message); }
  });
});
// ───── the automatic flow, driven through its whole life against the fake Sheet ─────
const AUTO_BODY = '<p>Hi {{firstName}},</p><p>A short note.</p><p>Not relevant? Write to {{unsubscribe}}.</p>';
function autoWorld_(opts = {}) {
  const senders = opts.senders || ['vyom.chopra@moveinsync.com'];
  const app = createFakeApps({ user: opts.user || senders[0] });
  app.bootstrap();
  senders.forEach((email, i) => {
    app.insert('Senders', [{ email, display_name: 'S' + i, status: 'active', ramp_start_date: new Date(Date.now() - 30 * 864e5),
      timezone: 'Asia/Kolkata', last_heartbeat: new Date(), sends_expire_at: '', capabilities: { signals: false } }]);
    if (opts.mode !== 'none') {
      app.insert('Delegations', [{ id: 'dg' + i, requested_by: senders[0], delegator_email: email, status: 'approved',
        approval_mode: opts.mode || 'blanket', days_requested: 14, days_approved: 14 }]);
    }
  });
  const emails = typeof opts.emails === 'function' ? opts.emails(app, senders)
    : Array.from({ length: opts.people || 12 }, (_, i) => `p${i}@example.com`);
  const csv = 'Email,First Name\n' + emails.map((e, i) => `${e},P${i}`).join('\n');
  const list = app.call('createListFromCsv', 'L1', csv, 'l.csv');
  const start = (extra) => app.call('startAutoCampaign', { name: 'Auto test', subject: 'Quick note, {{firstName}}', preheader: 'A short thought',
    bodySource: AUTO_BODY, senderPool: senders, listId: list.id, tzMode: 'sender', ...extra });
  const camp = () => app.rows('Campaigns')[0];
  const advance = (inMinutes = 0, killed = false) => app.call('advanceCampaign_', camp(), new Date(Date.now() + inMinutes * 60000), killed);
  const markSent = (rows, atOffsetMin = 0) => rows.forEach((q) => app.call('updateRow_', 'Queue', q.id,
    { status: 'sent', sent_at: new Date(Date.now() + atOffsetMin * 60000) }));
  const seeds = () => app.rows('Queue').filter((q) => String(q.recipient_id).startsWith('seed:'));
  const prospects = () => app.rows('Queue').filter((q) => !String(q.recipient_id).startsWith('seed:') && !String(q.recipient_id).startsWith('test:'));
  return { app, senders, list, start, camp, advance, markSent, seeds, prospects };
}

check('automatic flow: approval -> test emails -> first sends -> soak -> release -> completed, inside India hours', () => {
  const w = autoWorld_();
  const r = w.start();
  if (!r.started || r.added !== 12) throw new Error('did not start: ' + JSON.stringify(r));
  if (w.camp().status !== 'awaiting_approval' || w.camp().auto_started_by !== w.senders[0]) throw new Error('not handed to the advancer: ' + JSON.stringify(w.camp()));
  if (!w.app.state.triggers.includes('advanceCampaigns_')) throw new Error('the background trigger was not installed');
  if (!r.estimate || r.estimate.businessDays < 1) throw new Error('no estimate returned');

  // blanket sender -> approved at once -> test emails go out from the sender
  if (!/seeding started/.test(w.advance())) throw new Error('did not move to seeding');
  if (w.camp().status !== 'seeding' || w.seeds().length !== w.app.eval('SEED_MAILBOXES.length')) throw new Error('wrong seed rows: ' + w.seeds().length);
  if (!/waiting for test emails/.test(w.advance())) throw new Error('should wait while the test emails are pending');
  w.markSent(w.seeds());
  if (!/canary launched/.test(w.advance())) throw new Error('did not launch the first sends after the tests passed');
  if (w.camp().status !== 'canary_wait' || w.prospects().length !== 5) throw new Error('canary wrong: ' + w.camp().status + ' / ' + w.prospects().length);

  if (!/waiting for first sends/.test(w.advance())) throw new Error('should wait for the first sends');
  w.markSent(w.prospects());
  if (!/soaking/.test(w.advance(10))) throw new Error('should soak after the first sends');
  // soak over, but no bounce detection AND the list is not verified -> it must NOT release blind
  if (!/held/.test(w.advance(70))) throw new Error('released without any way to know the first sends were healthy');
  if (!/Needs a person/.test(w.camp().auto_note) || w.camp().status !== 'canary_wait') throw new Error('should say a person is needed: ' + w.camp().auto_note);
  // ...once the list is verified safe, it releases by itself
  const patches = {}; w.app.rows('Recipients').forEach((x) => { patches[x.id] = { verify_status: 'safe' }; });
  w.app.call('withLock_', () => w.app.call('updateRows_', 'Recipients', patches));
  if (!/released/.test(w.advance(70))) throw new Error('did not release a verified list');
  if (w.camp().status !== 'running' || w.prospects().length !== 12) throw new Error('release wrong: ' + w.camp().status + ' / ' + w.prospects().length);
  w.markSent(w.prospects());
  if (!/completed/.test(w.advance(80))) throw new Error('did not complete');
  if (w.camp().status !== 'completed') throw new Error('status ' + w.camp().status);
});
check('automatic flow: it waits for every sender, never releases after a failure, and respects the kill switch', () => {
  // a sender who reviews each campaign: nothing moves until THEY approve
  const w = autoWorld_({ mode: 'per_campaign' });
  const r = w.start();
  if (!r.approvals.some((a) => /self-approved|your Send is your approval/.test(a.action))) throw new Error('operator-as-sender should be approved by their own Send: ' + JSON.stringify(r.approvals));
  const w2 = autoWorld_({ senders: ['a@moveinsync.com', 'b@moveinsync.com'], mode: 'per_campaign', user: 'vyom.chopra@moveinsync.com' });
  const r2 = w2.start();
  if (r2.approvals.filter((a) => a.action === 'asked to review').length !== 2) throw new Error('both reviewers should be asked: ' + JSON.stringify(r2.approvals));
  if (w2.app.stats.mail.length !== 2) throw new Error('expected 2 review emails, sent ' + w2.app.stats.mail.length);
  if (!/waiting for approval/.test(w2.advance())) throw new Error('moved on without approval');
  w2.app.call('recordCampaignApproval_', w2.camp().id, 'a@moveinsync.com', 'approved', 'a@moveinsync.com');
  if (!/waiting for approval/.test(w2.advance())) throw new Error('ONE of two approving moved the campaign on');
  w2.app.call('recordCampaignApproval_', w2.camp().id, 'b@moveinsync.com', 'approved', 'b@moveinsync.com');
  if (!/seeding started/.test(w2.advance())) throw new Error('both approved but it did not start');
  // each sender is proven by its own test emails
  if (new Set(w2.seeds().map((q) => q.sender_email)).size !== 2) throw new Error('test emails were not sent from every sender');

  // kill switch: nothing advances, nothing is written
  const k = autoWorld_();
  k.start();
  k.app.insert('Control', [{ key: 'kill_switch', value: 'on', updated_at: new Date(), updated_by: 't' }]);
  if (!/held \(kill switch\)/.test(k.advance(0, true))) throw new Error('advanced with the kill switch on');
  if (k.camp().status !== 'awaiting_approval') throw new Error('status changed under the kill switch');

  // a failed test email stops the campaign instead of carrying on
  const f = autoWorld_(); f.start(); f.advance();
  f.app.call('updateRow_', 'Queue', f.seeds()[0].id, { status: 'failed', error: 'boom' });
  if (!/seed failed/.test(f.advance())) throw new Error('did not stop on a failed test email');
  if (f.camp().status !== 'paused' || !/boom/.test(f.camp().auto_note)) throw new Error('should pause and say why: ' + f.camp().status + ' ' + f.camp().auto_note);
  // a failed first send stops it too
  const c = autoWorld_(); c.start(); c.advance(); c.markSent(c.seeds()); c.advance();
  c.app.call('updateRow_', 'Queue', c.prospects()[0].id, { status: 'failed', error: 'rejected' });
  if (!/canary failed/.test(c.advance()) || c.camp().status !== 'paused') throw new Error('a failed first send did not stop the campaign');
});
check('automatic flow: bad content starts nothing, a new sender is invited once, and the first sends cover every sender', () => {
  // preflight failure (no unsubscribe line) -> no approvals requested, no mail, no state change
  const w = autoWorld_({ mode: 'none', senders: ['vyom.chopra@moveinsync.com'] });
  const bad = w.start({ bodySource: '<p>Hi {{firstName}}</p>' });
  if (bad.started || !bad.problems.some((p) => p.check === 'unsubscribe_present')) throw new Error('bad content was accepted: ' + JSON.stringify(bad));
  if (w.camp().status !== 'draft' || w.app.stats.mail.length !== 0) throw new Error('a failed preflight still changed state or sent mail');

  // a sender who has never onboarded is invited; asking again re-uses the waiting request
  const n = autoWorld_({ senders: ['vyom.chopra@moveinsync.com'] });
  n.app.insert('Lists', []); // no-op
  const r = n.app.call('startAutoCampaign', { name: 'N', subject: 'Hi {{firstName}}', preheader: 'p', bodySource: AUTO_BODY,
    senderPool: ['vyom.chopra@moveinsync.com', 'new.sender@moveinsync.com'], listId: n.list.id, tzMode: 'sender' });
  const inv = r.approvals.find((a) => a.email === 'new.sender@moveinsync.com');
  if (inv.action !== 'invited') throw new Error('the new sender was not invited: ' + JSON.stringify(r.approvals));
  const r2 = n.app.call('startAutoCampaign', { name: 'N2', subject: 'Hi {{firstName}}', preheader: 'p', bodySource: AUTO_BODY,
    senderPool: ['vyom.chopra@moveinsync.com', 'new.sender@moveinsync.com'], listId: n.list.id, tzMode: 'sender' });
  if (r2.approvals.find((a) => a.email === 'new.sender@moveinsync.com').action !== 'invite already waiting') throw new Error('a second ask replaced the first');
  if (n.app.rows('Delegations').filter((d) => d.delegator_email === 'new.sender@moveinsync.com' && d.status === 'pending').length !== 1)
    throw new Error('more than one live request for the same person');

  // the first sends include someone from every sender, not just whoever is first in the file
  // Deterministic worst case: the first SIX people in the file all belong to the first sender, so
  // "the first five by import order" would never touch the other two senders.
  const m = autoWorld_({ senders: ['a@moveinsync.com', 'b@moveinsync.com', 'c@moveinsync.com'], user: 'vyom.chopra@moveinsync.com',
    emails: (app, pool) => {
      const by = { 'a@moveinsync.com': [], 'b@moveinsync.com': [], 'c@moveinsync.com': [] };
      for (let i = 0; Object.values(by).some((v) => v.length < 8); i++) {
        const e = `w${i}@example.com`; const who = app.call('stickySenderForEmail_', e, pool);
        if (by[who].length < 8) by[who].push(e);
      }
      return [...by['a@moveinsync.com'], ...by['b@moveinsync.com'], ...by['c@moveinsync.com']];
    } });
  if (m.app.rows('Recipients').length) throw new Error('setup: recipients should not exist before the campaign starts');
  m.start(); m.advance(); m.markSent(m.seeds()); m.advance();
  const first = new Set(m.prospects().map((q) => q.sender_email));
  if (first.size !== 3) throw new Error('first sends did not cover all three senders: ' + [...first].join());
});
check('the estimate matches what the scheduler does: 1,500 people over 4 fresh-ramped senders', () => {
  const w = autoWorld_({ senders: ['a@moveinsync.com', 'b@moveinsync.com', 'c@moveinsync.com', 'd@moveinsync.com'], people: 400, user: 'vyom.chopra@moveinsync.com' });
  const est = w.app.call('estimateForSelection', w.list.id, w.senders);
  if (est.people !== 400 || est.perSender.length !== 4) throw new Error('bad estimate: ' + JSON.stringify(est));
  // 400 / 4 = ~100 each at 20/day (ramped 30 days ago) = about 5 business days
  if (est.businessDays < 4 || est.businessDays > 8) throw new Error('estimate of ' + est.businessDays + ' business days is off for ~100 people per sender at 20/day');
  w.start();
  w.advance(); w.markSent(w.seeds()); w.advance(); w.markSent(w.prospects());
  w.app.call('updateRow_', 'Campaigns', w.camp().id, { status: 'canary_wait' });
  const verified = {}; w.app.rows('Recipients').forEach((x) => { verified[x.id] = { verify_status: 'safe' }; });
  w.app.call('withLock_', () => w.app.call('updateRows_', 'Recipients', verified));
  w.advance(70);
  const days = new Set(w.prospects().map((q) => q.due_at_utc.slice(0, 10)));
  if (Math.abs(days.size - est.businessDays) > 1) throw new Error('scheduled over ' + days.size + ' days but estimated ' + est.businessDays);
});
check('the admin manifest declares a permission for every Apps Script service the console uses', () => {
  // Once oauthScopes is set explicitly, Apps Script grants ONLY those: a service whose scope is missing fails at the
  // first call with "you do not have permission". Health monitoring called ScriptApp for months without
  // script.scriptapp declared, so it could never have installed — nothing noticed, because nothing checked.
  const scopes = JSON.parse(readFileSync('admin/appsscript.json', 'utf8')).oauthScopes || [];
  const src = readdirSync('admin').filter(f => f.endsWith('.gs'))
    .map(f => stripComments_(readFileSync(`admin/${f}`, 'utf8'))).join('\n');
  const need = [
    [/\bSpreadsheetApp\./, 'https://www.googleapis.com/auth/spreadsheets'],
    [/\bUrlFetchApp\./, 'https://www.googleapis.com/auth/script.external_request'],
    [/\bMailApp\./, 'https://www.googleapis.com/auth/script.send_mail'],
    [/\bScriptApp\./, 'https://www.googleapis.com/auth/script.scriptapp'],
    [/\bSession\.getActiveUser/, 'https://www.googleapis.com/auth/userinfo.email'],
  ];
  const missing = need.filter(([re, scope]) => re.test(src) && !scopes.includes(scope)).map(([, scope]) => scope);
  if (missing.length) throw new Error('code uses services whose scope is not declared: ' + missing.join(', '));
});
check('gateway (run for real): each sender sees a campaign until THEY decide, and one sender approving does not clear the other', () => {
  const gw = createFakeApps({ project: 'gateway' });
  gw.bootstrap();
  const SECRET = 's3cret';
  const hash = gw.call('sha256Hex_', SECRET);
  ['a@moveinsync.com', 'b@moveinsync.com'].forEach((email) => {
    gw.insert('Senders', [{ email, display_name: email, status: 'active', secret_hash: hash, timezone: 'Asia/Kolkata',
      last_heartbeat: new Date(), sends_expire_at: '', ramp_start_date: new Date(Date.now() - 30 * 864e5) }]);
    gw.insert('Delegations', [{ id: 'd-' + email, requested_by: 'op@moveinsync.com', delegator_email: email, status: 'approved', approval_mode: 'per_campaign' }]);
  });
  gw.insert('Campaigns', [{ id: 'c1', name: 'T', status: 'awaiting_approval', subject: 'Hi {{firstName}}', preheader: 'x',
    body_source: '<p>Hi {{firstName}}</p><p>{{unsubscribe}}</p>', sender_pool: 'a@moveinsync.com,b@moveinsync.com',
    created_by: 'op@moveinsync.com', auto_mode: '1' }]);

  const pendingFor = (email) => gw.call('pendingCampaignsForSender', email, SECRET).campaigns.map((c) => c.id);
  if (pendingFor('a@moveinsync.com').join() !== 'c1' || pendingFor('b@moveinsync.com').join() !== 'c1') throw new Error('both senders should be asked to review it');
  gw.call('decideCampaignAsSender', 'a@moveinsync.com', SECRET, 'c1', true, '');
  if (pendingFor('a@moveinsync.com').length !== 0) throw new Error('it should leave A\'s queue once A has decided');
  if (pendingFor('b@moveinsync.com').join() !== 'c1') throw new Error('A approving hid the campaign from B — the original bug');
  let again = false;
  try { gw.call('decideCampaignAsSender', 'a@moveinsync.com', SECRET, 'c1', true, ''); } catch (e) { again = /already approved/.test(e.message); }
  if (!again) throw new Error('a sender could approve twice');
  // a wrong secret is refused before anything is read or written
  let denied = false;
  try { gw.call('pendingCampaignsForSender', 'a@moveinsync.com', 'wrong'); } catch (e) { denied = /Bad secret/.test(e.message); }
  if (!denied) throw new Error('bad secret accepted');
  // B rejecting halts the whole campaign — a "no" cannot be waited out
  gw.call('decideCampaignAsSender', 'b@moveinsync.com', SECRET, 'c1', false, 'not for me');
  if (gw.rows('Campaigns')[0].status !== 'halted') throw new Error('a rejection did not halt the campaign');
  const dec = gw.rows('CampaignApprovals').map((r) => r.sender_email + ':' + r.decision).join();
  if (dec !== 'a@moveinsync.com:approved,b@moveinsync.com:rejected') throw new Error('decisions not recorded per sender: ' + dec);
});
// ───── Issues and the Home model ─────
function issueWorld_(opts = {}) {
  const app = createFakeApps({ user: 'vyom.chopra@moveinsync.com' });
  app.bootstrap();
  const now = new Date('2026-12-10T10:00:00Z'); // a Thursday morning in India
  const hoursAgo = (h) => new Date(now.getTime() - h * 3600000);
  const sender = (email, extra = {}) => ({ email, display_name: email.split('@')[0], status: 'active', ramp_start_date: hoursAgo(24 * 30),
    timezone: 'Asia/Kolkata', last_heartbeat: now, sends_expire_at: '', capabilities: { signals: false }, ...extra });
  const camp = (id, extra = {}) => ({ id, name: 'Camp ' + id, status: 'running', subject: 's', preheader: 'p', body_source: 'b {{unsubscribe}}',
    sender_pool: 'asha@moveinsync.com', tz_mode: 'sender', created_by: 'vyom.chopra@moveinsync.com', created_at: hoursAgo(48),
    auto_mode: '1', auto_started_by: 'vyom.chopra@moveinsync.com', auto_started_at: hoursAgo(48), ...extra });
  const queued = (campaignId, senderEmail, n, due) => Array.from({ length: n }, (_, i) => ({ id: `${campaignId}-${senderEmail.split('@')[0]}-${i}-q`,
    campaign_id: campaignId, recipient_id: `${campaignId}-r${senderEmail.split('@')[0]}${i}`, sender_email: senderEmail, due_at_utc: due, status: 'pending', attempts: 0 }));
  return { app, now, hoursAgo, sender, camp, queued };
}

check('a sender is never scheduled into the past: today\'s slots fit into what is left of the window', () => {
  const app = createFakeApps(); app.bootstrap();
  const thursday = new Date(2026, 11, 17);                        // calendar day only; the zone is passed separately
  const due = (offset, nowIso) => app.call('dueAtNotInPast_', thursday, offset, 480, 'Asia/Kolkata', new Date(nowIso)).getTime();
  const IST = (hh, mm) => Date.parse('2026-12-17T00:00:00Z') + ((hh * 60 + mm) - 330) * 60000;   // an Indian wall-clock time on 17 Dec, as UTC
  // launched at 15:14 India time (the real Test_1 case): every slot must be after now, in the same order, and before the window closes
  const nowIso = '2026-12-17T09:44:36Z';
  const slots = [30, 120, 260, 400, 479].map((m) => due(m, nowIso));
  slots.forEach((s) => {
    if (s < Date.parse(nowIso) + 2 * 60000) throw new Error('a slot is still in the past: ' + new Date(s).toISOString());
    if (s > IST(17, 0)) throw new Error('a slot is after the window closes: ' + new Date(s).toISOString());
  });
  if (slots.some((s, i) => i && s <= slots[i - 1])) throw new Error('squeezing changed the order, or collapsed slots onto one minute');
  // launched before the window opens: left exactly as laid out
  if (due(120, '2026-12-17T02:00:00Z') !== IST(11, 0)) throw new Error('a slot on a day that has not started was moved');
  // launched with 10 minutes of the window left: everything moves to the next business day, not into the last few minutes
  const late = due(120, '2026-12-17T11:20:00Z');
  if (late < IST(9, 0) + 864e5) throw new Error('a launch at 16:50 still scheduled into today: ' + new Date(late).toISOString());
  // the real planner uses it: nothing it writes is due in the past
  const w = issueWorld_();
  w.app.insert('Senders', [w.sender('a@moveinsync.com', { last_heartbeat: new Date() })]);
  w.app.insert('Campaigns', [w.camp('c1', { status: 'preflight_passed', sender_pool: 'a@moveinsync.com' })]);
  const recips = Array.from({ length: 5 }, (_, i) => ({ id: 'c1-r' + i, campaign_id: 'c1', email: 'p' + i + '@example.com', assigned_sender: 'a@moveinsync.com', status: 'queued' }));
  const before = Date.now();
  const plan = w.app.call('planForSender_', w.app.rows('Campaigns')[0], 'a@moveinsync.com', recips, []);
  plan.queueRows.forEach((q) => { if (new Date(q.due_at_utc).getTime() < before) throw new Error('planForSender_ scheduled a send in the past: ' + q.due_at_utc); });
});
check('the restart link checks in at once, so a stuck alert clears instead of waiting for the timer', () => {
  const web = readFileSync('agent/Web.gs', 'utf8');
  const repair = web.match(/if \(p\.repair === '1'\) \{[\s\S]*?\n  \}\n/);
  if (!repair) throw new Error('repair route not found');
  if (!/ensureAgentTrigger_\(\);[\s\S]*checkNowHtml_\(\)/.test(repair[0])) throw new Error('the restart page installs the timer but does not run a check, so the sender stays "not checking in" until the timer fires');
  const fn = web.match(/function checkNowHtml_\(\) \{[\s\S]*?\n\}/);
  if (!fn || !/tick\(\);/.test(fn[0]) || !/lastTickStatus_\(\)/.test(fn[0])) throw new Error('checkNowHtml_ must run tick() and report its outcome');
  if (!/p\.tick === '1'\) \{\s*return html_\([^;]*checkNowHtml_\(\)/.test(web)) throw new Error('?tick=1 and the restart page no longer share one check');
  const w = issueWorld_();
  w.app.insert('Senders', [w.sender('asha@moveinsync.com')]);
  w.app.insert('Campaigns', [w.camp('c1')]);
  w.app.insert('Queue', w.queued('c1', 'asha@moveinsync.com', 4, w.hoursAgo(2)));
  w.app.call('runIssueCheck_', w.now);
  const alert = w.app.rows('Issues').find((i) => i.kind === 'queue_backlog');
  if (!alert || !/restart link makes it check in and send straight away/.test(alert.detail)) throw new Error('the alert does not say what the restart link now does: ' + (alert && alert.detail));
});
check('approving is not a check-in: a sender whose app never ran does not look alive', () => {
  const gw = createFakeApps({ project: 'gateway' }); gw.bootstrap();
  gw.insert('Delegations', [{ id: 'd1', requested_by: 'vyom.chopra@moveinsync.com', delegator_email: 'anamika@moveinsync.com', status: 'pending',
    claim_token: 'abc123', days_requested: 8, created_at: new Date() }]);
  gw.call('approveDelegation', 'abc123', 'anamika@moveinsync.com', 'secret', 8, 'blanket', 'Anamika', 'Asia/Kolkata');
  const row = gw.rows('Senders').find((s) => s.email === 'anamika@moveinsync.com');
  if (row.last_heartbeat) throw new Error('approving stamped a heartbeat, so a sender whose timer never ran looked alive: ' + row.last_heartbeat);
  if (!gw.call('senderState_', row).stale) throw new Error('a sender with no heartbeat is not treated as stale');
});
check('the test email step says queued, and warns within half an hour when it is not picked up', () => {
  const w = autoWorld_({ senders: ['vyom.chopra@moveinsync.com', 'asha@moveinsync.com'], people: 6 });
  w.start(); w.advance();
  if (!/queued/.test(w.camp().auto_note) || /Test emails sent/.test(w.camp().auto_note)) throw new Error('the note claims the test emails were sent when they are only queued: ' + w.camp().auto_note);
  w.advance(31);
  if (!/still not sent after/.test(w.camp().auto_note)) throw new Error('no warning 31 minutes after a test email that never went out: ' + w.camp().auto_note);
});
check('whoever hears about a stuck sender also gets that sender\'s restart link', () => {
  const w = issueWorld_();
  const { app, now } = w;
  app.insert('Senders', [w.sender('asha@moveinsync.com', { last_heartbeat: w.hoursAgo(3) })]);
  app.insert('Campaigns', [w.camp('c1')]);
  app.insert('Queue', w.queued('c1', 'asha@moveinsync.com', 4, w.hoursAgo(1)));
  app.call('runIssueCheck_', now);
  const toAdmin = app.stats.mail.find((m) => m.to === 'vyom.chopra@moveinsync.com');
  if (!toAdmin) throw new Error('the admin was not told');
  if (!/\?repair=1/.test(toAdmin.body) || !/asha@moveinsync\.com opens this once/.test(toAdmin.body)) throw new Error('the admin was told "the restart link fixes it" with no link to pass on:\n' + toAdmin.body);
});
check('issues: opened once, refreshed without re-alerting, and resolved by the system when the cause clears', () => {
  const w = issueWorld_();
  const { app, now } = w;
  app.insert('Senders', [w.sender('asha@moveinsync.com', { last_heartbeat: w.hoursAgo(3) })]);   // stopped 3 hours ago
  app.insert('Campaigns', [w.camp('c1')]);
  app.insert('Queue', w.queued('c1', 'asha@moveinsync.com', 37, w.hoursAgo(1)));                 // 37 emails due, unsent

  let r = app.call('runIssueCheck_', now);
  if (r.opened !== 1) throw new Error('expected one issue, got ' + JSON.stringify(r));
  let issues = app.rows('Issues');
  if (issues[0].kind !== 'agent_dead' || issues[0].severity !== 'critical' || Number(issues[0].people) !== 37)
    throw new Error('wrong issue: ' + JSON.stringify(issues[0]));
  if (!/37 email/.test(issues[0].summary) || !/Asha|asha/.test(issues[0].summary)) throw new Error('summary should name the sender and the size: ' + issues[0].summary);
  // the sender gets the one-click restart link; the runner and an admin are told too
  const toAsha = app.stats.mail.find((m) => m.to === 'asha@moveinsync.com');
  if (!toAsha || !/repair=1/.test(toAsha.body)) throw new Error('the stuck sender did not get a restart link');
  if (!app.stats.mail.some((m) => m.to === 'vyom.chopra@moveinsync.com')) throw new Error('the runner/admin was not told');
  const mailAfterOpen = app.stats.mail.length;

  // same condition again: refreshed, not repeated, nobody emailed twice
  r = app.call('runIssueCheck_', new Date(now.getTime() + 5 * 60000));
  if (r.opened !== 0 || app.rows('Issues').length !== 1) throw new Error('the same problem was opened twice: ' + JSON.stringify(r));
  if (app.stats.mail.length !== mailAfterOpen) throw new Error('people were alerted again about the same problem');

  // the sender restarts: it clears itself, no human closes it
  app.call('updateRow_', 'Senders', 'asha@moveinsync.com', { last_heartbeat: new Date(now.getTime() + 6 * 60000) });
  r = app.call('runIssueCheck_', new Date(now.getTime() + 7 * 60000));
  issues = app.rows('Issues');
  if (r.resolved !== 1 || issues[0].state !== 'resolved' || issues[0].resolved_by !== 'system') throw new Error('did not auto-resolve: ' + JSON.stringify(issues[0]));
});
check('issues: the August problem cannot happen — removed senders, idle senders and expired senders raise nothing, and old alerts clear', () => {
  const w = issueWorld_();
  const { app, now } = w;
  // an idle sender with a stale heartbeat and nothing to send is not "broken"
  app.insert('Senders', [w.sender('idle@moveinsync.com', { last_heartbeat: w.hoursAgo(72) })]);
  // a sender whose window ended is not supposed to be sending, however stale
  app.insert('Senders', [w.sender('expired@moveinsync.com', { last_heartbeat: w.hoursAgo(72), sends_expire_at: w.hoursAgo(24) })]);
  app.insert('Campaigns', [w.camp('c9', { sender_pool: 'expired@moveinsync.com' })]);
  app.insert('Queue', w.queued('c9', 'expired@moveinsync.com', 5, w.hoursAgo(2)));
  app.call('runIssueCheck_', now);
  // ...but one whose approved days ended with mail still waiting IS a problem a person must see — once, and not as a dead agent
  const first = app.rows('Issues').map((i) => i.subject_key);
  if (first.join() !== 'window_lapsed:expired@moveinsync.com') throw new Error('an expired sender with 5 emails waiting should raise exactly one window issue: ' + JSON.stringify(first));
  app.rows('Queue').forEach((q) => app.call('updateRow_', 'Queue', q.id, { status: 'cancelled' }));
  app.call('runIssueCheck_', now);
  if (app.rows('Issues').length !== 1 || app.rows('Issues')[0].state !== 'resolved') throw new Error('the window issue did not clear once nothing was waiting');
  if (app.rows('Issues').filter((i) => i.state === 'open').length !== 0) throw new Error('raised issues for senders that are not meant to be sending: ' + JSON.stringify(app.rows('Issues').map((i) => i.subject_key)));

  // an open alert about a sender that has since been removed resolves itself on the next check
  app.insert('Issues', [{ id: 'old1', kind: 'agent_dead', subject_key: 'agent_dead:gone@gmail.com', sender_email: 'gone@gmail.com', people: 1,
    severity: 'critical', state: 'open', summary: 'Sending is stuck on gone', detail: 'x', opened_at: w.hoursAgo(2000), last_seen_at: w.hoursAgo(2000) }]);
  const r = app.call('runIssueCheck_', now);
  const old = app.rows('Issues').find((i) => i.id === 'old1');
  if (r.resolved !== 1 || old.state !== 'resolved') throw new Error('a stale alert for a removed sender stayed open');
  if (app.call('buildHomeModel_', now).issues.length !== 0) throw new Error('Home still shows a resolved alert');
});
check('issues: a paused sender is shown with a Resume fix, an admin can resume it, and a lapse from long ago raises nothing', () => {
  const w = issueWorld_();
  const { app, now } = w;
  app.insert('Senders', [w.sender('asha@moveinsync.com', { status: 'paused' }), w.sender('old@moveinsync.com', { sends_expire_at: w.hoursAgo(24 * 45) })]);
  app.insert('Control', [{ key: 'sender_paused:asha@moveinsync.com', value: '3 of the last 40 emails bounced (7.5%, limit 3%)', updated_at: now, updated_by: 'system:bounce-rate-breach' }]);
  app.insert('Campaigns', [w.camp('c1')]);
  app.insert('Queue', [...w.queued('c1', 'asha@moveinsync.com', 4, w.hoursAgo(1)), ...w.queued('c1', 'old@moveinsync.com', 3, w.hoursAgo(24 * 40))]);
  // the same bounces also sit in today's Health row; they must not raise a second, separate alert
  app.insert('Health', [{ date: new Date().toISOString().slice(0, 10), sender_email: 'asha@moveinsync.com', sent: 40, bounced: 3, replied: 0, unsubscribed: 0, bounce_rate: 7.5, complaint_rate: 0 }]);
  app.call('runIssueCheck_', now);
  const keys = app.rows('Issues').map((i) => i.subject_key).sort().join();
  if (keys !== 'sender_paused:asha@moveinsync.com') throw new Error('expected only the paused sender, got ' + keys);
  const issue = app.rows('Issues')[0];
  if (!/3 of the last 40 emails bounced/.test(issue.detail) || !/Nobody else is affected/.test(issue.detail)) throw new Error('the reason is not on the screen: ' + issue.detail);
  const home = app.call('buildHomeModel_', now).issues[0];
  if (!home.fixes.some((f) => f.id === 'resume_sender')) throw new Error('Home offers no Resume fix: ' + JSON.stringify(home.fixes));
  app.call('resumePausedSender', 'asha@moveinsync.com');
  if (app.rows('Senders').find((s) => s.email === 'asha@moveinsync.com').status !== 'active') throw new Error('Resume did not reactivate the sender');
  app.call('runIssueCheck_', now);
  if (app.rows('Issues').some((i) => i.state === 'open')) throw new Error('the issue stayed open after the sender was resumed');
});
check('the Checks step warns when a sender\'s approved days end before their share of the list is done', () => {
  const me = 'vyom.chopra@moveinsync.com';
  const app = seededCampaign_([me, 'asha@moveinsync.com']);
  const csv = 'Email,First Name\n' + Array.from({ length: 100 }, (_, i) => `person${i}@example.com,P${i}`).join('\n');
  const list = app.call('createListFromCsv', 'L', csv, 'l.csv');
  const input = { subject: 'Quick note', preheader: 'A thought', bodySource: '<p>Hi {{firstName}},</p><p>Hello there.</p><p>Write to {{unsubscribe}} to stop.</p>',
    senderPool: [me, 'asha@moveinsync.com'], listId: list.id };
  const lines = (r) => r.checks.filter((c) => /^window:/.test(c.id));
  if (lines(app.call('reviewDraft', input)).length !== 0) throw new Error('warned although no approval ends soon');
  app.call('updateRow_', 'Senders', 'asha@moveinsync.com', { sends_expire_at: new Date(Date.now() + 864e5) });
  const r = app.call('reviewDraft', input);
  const w = lines(r);
  if (w.length !== 1 || w[0].id !== 'window:asha@moveinsync.com' || w[0].level !== 'warn' || !/approval ends .* would take until/.test(w[0].text)) throw new Error('expected one warning for asha: ' + JSON.stringify(w));
  if (!r.ok) throw new Error('a warning must not block the send');
});
check('tracking relay: a request line that cannot be parsed gets a 400 and does not stop the relay', async () => {
  process.env.RELAY_NO_LISTEN = '1';
  const { createRelay } = await import('../tracking-relay/server.mjs');
  const net = await import('node:net');
  const server = createRelay({ gatewayUrl: 'http://gateway.invalid/exec', fetchImpl: async () => ({ ok: true }) });
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  const raw = (line) => new Promise((res) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(line + ' HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
    let d = ''; s.on('data', (b) => { d += b; }); s.on('close', () => res(d.split('\r\n')[0])); s.on('error', () => res('error'));
    setTimeout(() => { s.destroy(); res(d.split('\r\n')[0] || 'no answer'); }, 1500);
  });
  let crashed = null;
  const onCrash = (e) => { crashed = e; };
  process.on('uncaughtException', onCrash);
  try {
    const bad = await raw('GET //');
    if (!/ 400 /.test(bad)) throw new Error('a request line that cannot be parsed was not answered with 400: ' + bad);
    await new Promise((r) => setTimeout(r, 50));
    if (crashed) throw new Error('the relay threw instead of answering: ' + crashed.message);
    if (!/ 200 /.test(await raw('GET /healthz'))) throw new Error('the relay stopped answering after a bad request');
    if (!/ 200 /.test(await raw('GET /o.gif?px=0123456789abcdef0123456789abcdef'))) throw new Error('the image stopped being served');
  } finally { process.removeListener('uncaughtException', onCrash); server.close(); server.closeAllConnections && server.closeAllConnections(); }
});
check('issues: kill switch, release-needed, waiting-too-long and failed-stop are raised; a person pressing Stop is not a problem', () => {
  const w = issueWorld_();
  const { app, now } = w;
  app.insert('Senders', [w.sender('asha@moveinsync.com')]);
  app.insert('Campaigns', [
    w.camp('hold', { status: 'canary_wait', auto_note: 'Needs a person: bounces cannot be detected here and only 0% of the list is verified safe' }),
    w.camp('wait', { status: 'awaiting_approval', auto_started_at: w.hoursAgo(6), auto_note: 'Waiting for approval: waiting on x' }),
    w.camp('broke', { status: 'paused', auto_note: 'Stopped: a test email failed (asha: boom)' }),
    w.camp('manual', { status: 'paused', auto_note: 'Stopped by vyom.chopra@moveinsync.com' }),
  ]);
  app.insert('Control', [{ key: 'kill_switch', value: 'on', updated_at: now, updated_by: 'vyom.chopra@moveinsync.com' }]);
  app.call('runIssueCheck_', now);
  const keys = app.rows('Issues').map((i) => i.subject_key).sort();
  const want = ['campaign_stopped:broke', 'kill_switch_on', 'needs_release:hold', 'waiting_approval:wait'];
  if (keys.join() !== want.join()) throw new Error('raised ' + keys.join(', ') + ' — wanted ' + want.join(', '));
  app.call('updateRow_', 'Control', 'kill_switch', { value: 'off' });
  app.call('runIssueCheck_', new Date(now.getTime() + 300000));
  if (app.rows('Issues').find((i) => i.kind === 'kill_switch_on').state !== 'resolved') throw new Error('turning the kill switch off did not clear its issue');
});
check('the self-test and the data check each resolve only their own issues, so they never close each other\'s', () => {
  const w = issueWorld_();
  const { app, now } = w;
  app.insert('Senders', [w.sender('asha@moveinsync.com')]);
  const open = (id, kind, key) => ({ id, kind, subject_key: key, people: 1, severity: 'warn', state: 'open', summary: id, detail: 'd', opened_at: w.hoursAgo(1), last_seen_at: now });
  app.insert('Issues', [open('st', 'selftest', 'selftest:gateway'), open('ag', 'agent_dead', 'agent_dead:nobody@moveinsync.com')]);
  // the 5-minute data check finds nothing, so it closes the data issue — but must leave the self-test one alone
  app.call('runIssueCheck_', now);
  let rows = app.rows('Issues');
  if (rows.find((i) => i.id === 'st').state !== 'open') throw new Error('the data check closed a self-test issue');
  if (rows.find((i) => i.id === 'ag').state !== 'resolved') throw new Error('the data check did not close its own cleared issue');
  // and the other way round: a passing self-test closes self-test issues only
  app.call('updateRow_', 'Issues', 'ag', { state: 'open', resolved_at: '', resolved_by: '' });
  app.call('runIssueCheck_', now, [], { kinds: ['selftest'] });
  rows = app.rows('Issues');
  if (rows.find((i) => i.id === 'st').state !== 'resolved') throw new Error('a passing self-test did not clear its own issue');
  if (rows.find((i) => i.id === 'ag').state !== 'open') throw new Error('the self-test closed a data issue');
});
check('home: problems are ranked by people affected x time open, and every number comes from one source', () => {
  const w = issueWorld_();
  const { app, now } = w;
  app.insert('Senders', [w.sender('asha@moveinsync.com'), w.sender('dev@moveinsync.com')]);
  app.insert('Campaigns', [w.camp('big', { sender_pool: 'asha@moveinsync.com' }), w.camp('small', { sender_pool: 'dev@moveinsync.com' })]);
  const row = (id, key, people, hours, sev = 'warn') => ({ id, kind: 'bounce_rate', subject_key: key, campaign_id: '', sender_email: '', people, severity: sev,
    state: 'open', summary: id, detail: 'd', opened_at: w.hoursAgo(hours), last_seen_at: now });
  // 500 people open for 1h (score 1000) outranks 5 people open for 100h (score 505)
  app.insert('Issues', [row('small-old', 'k1', 5, 100), row('big-new', 'k2', 500, 1), row('tie-warn', 'k3', 10, 0), row('tie-crit', 'k4', 10, 0, 'critical')]);
  const m = app.call('buildHomeModel_', now);
  if (m.issues.map((i) => i.id).join() !== 'big-new,small-old,tie-crit,tie-warn') throw new Error('wrong order: ' + m.issues.map((i) => i.id + ':' + i.score).join(' '));
  if (m.verdict.open !== m.issues.length || m.verdict.open !== 4) throw new Error('the headline count disagrees with the list');
  // red problems are weighted 10x: a small critical one outranks a medium amber one, but not a vastly bigger/older amber one
  app.insert('Issues', [row('red-small', 'k5', 37, 3, 'critical'), row('amber-medium', 'k6', 100, 1), row('amber-huge', 'k7', 3000, 2)]);
  const m2 = app.call('buildHomeModel_', now).issues.map((i) => i.id);
  if (m2.indexOf('red-small') > m2.indexOf('amber-medium')) throw new Error('a stuck sender ranked below a routine amber item: ' + m2.join());
  if (m2.indexOf('red-small') > m2.indexOf('big-new')) throw new Error('a small red problem should outrank a medium amber one: ' + m2.join());
  if (m2.indexOf('amber-huge') > m2.indexOf('red-small')) throw new Error('a vastly larger amber problem should still outrank a small red one: ' + m2.join());
  if (m.senders.ready !== 2 || m.senders.total !== 2) throw new Error('sender count: ' + JSON.stringify(m.senders));
});
check('home: replies and bounces are never shown as zero when they cannot be seen; meetings are marked as logged by hand', () => {
  const w = issueWorld_();
  const { app, now } = w;
  app.insert('Senders', [w.sender('asha@moveinsync.com'), w.sender('dev@moveinsync.com', { capabilities: { signals: true } })]);
  app.insert('Campaigns', [w.camp('blind', { sender_pool: 'asha@moveinsync.com' }), w.camp('seen', { sender_pool: 'dev@moveinsync.com' })]);
  const recips = (cid, n) => Array.from({ length: n }, (_, i) => ({ id: `${cid}-r${i}`, campaign_id: cid, email: `${cid}${i}@example.com`, status: 'sent', custom: {} }));
  app.insert('Recipients', [...recips('blind', 10), ...recips('seen', 100)]);
  app.insert('Queue', [...w.queued('blind', 'asha@moveinsync.com', 0, now), ...Array.from({ length: 100 }, (_, i) => ({ id: `s${i}`, campaign_id: 'seen', recipient_id: `seen-r${i}`,
    sender_email: 'dev@moveinsync.com', due_at_utc: now, status: 'sent', sent_at: now, sent_message_id: `<m${i}@mail.gmail.com>` }))]);
  ['seen-r0', 'seen-r1', 'seen-r2'].forEach((id) => app.call('updateRow_', 'Recipients', id, { status: 'bounced' }));   // 3 of 100 = 3.0%
  ['seen-r3', 'seen-r4'].forEach((id) => app.call('updateRow_', 'Recipients', id, { status: 'replied' }));
  app.call('updateRow_', 'Recipients', 'seen-r5', { meeting_at: now });
  const m = app.call('buildHomeModel_', now);
  const blind = m.campaigns.find((c) => c.id === 'blind').metrics;
  const seen = m.campaigns.find((c) => c.id === 'seen').metrics;
  if (blind.bounces.state !== 'unavailable' || blind.replies.state !== 'unavailable') throw new Error('an unobservable number was presented as measured: ' + JSON.stringify(blind));
  if ('pct' in blind.bounces || 'count' in blind.bounces) throw new Error('an unobservable bounce metric still carries a number');
  if (seen.bounces.state !== 'measured' || seen.bounces.pct !== 3 || seen.bounces.limit !== 3 || seen.bounces.over) throw new Error('bounces wrong: ' + JSON.stringify(seen.bounces));
  if (seen.replies.pct !== 2 || seen.meetings.count !== 1 || seen.meetings.state !== 'manual') throw new Error('replies/meetings wrong: ' + JSON.stringify(seen));
  if (m.capabilities.replyDetection || m.capabilities.bounceDetection) throw new Error('capabilities claim detection that one sender lacks');
  if (!m.notices.some((n) => /can't see replies or bounces/.test(n))) throw new Error('the screen is not told to explain the missing numbers');
  if (!m.notices.some((n) => /one email per person/.test(n))) throw new Error('the single-touch limitation is not stated');
  // the same campaign sent without Message-IDs: its bounces can never be matched, so a number would be a false zero
  app.rows('Queue').filter((q) => q.campaign_id === 'seen').forEach((q) => app.call('updateRow_', 'Queue', q.id, { sent_message_id: '' }));
  const untraceable = app.call('buildHomeModel_', now).campaigns.find((c) => c.id === 'seen').metrics;
  if (untraceable.bounces.state !== 'unavailable' || untraceable.replies.state !== 'unavailable')
    throw new Error('emails that cannot be traced were shown as measured: ' + JSON.stringify(untraceable.bounces));
  // a sender whose app has stopped is not looking at the inbox: the count is marked as behind, with who and since when
  if (seen.replies.stale || seen.bounces.stale) throw new Error('a sender who is checking in was marked as behind');
  app.rows('Queue').filter((q) => q.campaign_id === 'seen').forEach((q, i) => app.call('updateRow_', 'Queue', q.id, { sent_message_id: `<m${i}@mail.gmail.com>` }));
  app.call('updateRow_', 'Senders', 'dev@moveinsync.com', { last_heartbeat: w.hoursAgo(3) });
  const behind = app.call('buildHomeModel_', now).campaigns.find((c) => c.id === 'seen').metrics;
  if (!behind.replies.stale || behind.replies.stale.who !== 'dev' || !/IST/.test(behind.replies.stale.since) || !behind.bounces.stale)
    throw new Error('replies from a sender whose app stopped 3 hours ago are shown as up to date: ' + JSON.stringify(behind.replies));
  if (behind.replies.count !== 2) throw new Error('the replies already known were dropped: ' + JSON.stringify(behind.replies));
  if (!/m\.stale/.test(readFileSync('admin/ui/Home.html', 'utf8'))) throw new Error('the Home screen does not show that a count is behind');
  // an empty system is its own state, not a healthy one
  const e = issueWorld_(); e.app.insert('Senders', [e.sender('asha@moveinsync.com')]);
  if (e.app.call('buildHomeModel_', e.now).state !== 'empty') throw new Error('no campaigns should be the "empty" state');
});
check('assigning a problem: needs a colleague and a date, tells them, and it shows as overdue once the date passes', () => {
  const w = issueWorld_();
  const { app, now } = w;
  app.insert('Senders', [w.sender('asha@moveinsync.com')]);
  app.insert('Issues', [{ id: 'i1', kind: 'bounce_rate', subject_key: 'bounce_rate', people: 20, severity: 'critical', state: 'open', summary: 'Too many bounced',
    detail: 'd', opened_at: w.hoursAgo(5), last_seen_at: now }]);
  const bad = (fn) => { try { fn(); return false; } catch (e) { return true; } };
  if (!bad(() => app.call('assignIssue', 'i1', 'someone@gmail.com', '2026-12-12'))) throw new Error('assigned to an outside address');
  if (!bad(() => app.call('assignIssue', 'i1', 'asha@moveinsync.com', 'next week'))) throw new Error('accepted a vague date');
  app.resetStats();
  app.call('assignIssue', 'i1', 'asha@moveinsync.com', '2026-12-12', 'please clean the list');
  if (!app.stats.mail.some((m) => m.to === 'asha@moveinsync.com' && /2026-12-12/.test(m.body))) throw new Error('the assignee was not told, with the date');
  const open = app.call('buildHomeModel_', now).issues[0];
  if (open.assignedTo !== 'asha@moveinsync.com' || open.overdue) throw new Error('assignment not shown, or overdue too early: ' + JSON.stringify(open));
  const later = app.call('buildHomeModel_', new Date('2026-12-14T10:00:00Z')).issues[0];
  if (!later.overdue) throw new Error('it did not turn overdue after the due date');
});
check('opt-outs with no reply detection: a recorded daily check, and pasted opt-outs are suppressed at once', () => {
  const w = issueWorld_();
  const { app, now } = w;
  app.insert('Senders', [w.sender('asha@moveinsync.com')]);
  app.insert('Campaigns', [w.camp('c1')]);
  app.insert('Queue', [{ id: 'q1', campaign_id: 'c1', recipient_id: 'c1-r1', sender_email: 'asha@moveinsync.com', due_at_utc: w.hoursAgo(30), status: 'sent', sent_at: w.hoursAgo(30) }]);
  app.call('runIssueCheck_', now);
  if (!app.rows('Issues').some((i) => i.kind === 'optout_check_overdue' && i.state === 'open')) throw new Error('a sender who has been sending was never asked to check opt-outs');
  app.call('markOptoutsChecked', 'asha@moveinsync.com', 'stop1@example.com, stop2@example.com');
  const supp = app.rows('Suppression').map((s) => s.email).sort().join();
  if (supp !== 'stop1@example.com,stop2@example.com') throw new Error('pasted opt-outs were not suppressed: ' + supp);
  if (app.rows('Issues').find((i) => i.kind === 'optout_check_overdue').state !== 'resolved') throw new Error('recording the check did not clear the reminder');
});
check('finished campaigns tell the person who asked for them, and a clearing problem tells the people it was sent to', () => {
  const w = issueWorld_();
  const { app, now } = w;
  app.insert('Senders', [w.sender('asha@moveinsync.com')]);
  app.insert('Campaigns', [w.camp('c1', { request_ref: '12/01/2026 11:00:00|mimi@moveinsync.com' })]);
  app.call('notifyCampaignCompleted_', app.rows('Campaigns')[0]);
  const told = app.stats.mail.map((m) => m.to);
  if (!told.includes('mimi@moveinsync.com') || !told.includes('vyom.chopra@moveinsync.com')) throw new Error('requester/runner not told: ' + told.join());
  if (!app.stats.mail.every((m) => /can(no|')t yet see|cannot yet see/.test(m.body) || !/Finished/.test(m.subject))) throw new Error('the finish notice claims reply data it does not have');
  // a requester told about a problem is told when it is over
  app.insert('Campaigns', [w.camp('c2', { status: 'paused', auto_note: 'Stopped: a test email failed', request_ref: 'x|mimi@moveinsync.com' })]);
  app.resetStats();
  app.call('runIssueCheck_', now);
  if (!app.stats.mail.some((m) => m.to === 'mimi@moveinsync.com')) throw new Error('the requester was not told about the problem with their campaign');
  app.call('updateRow_', 'Campaigns', 'c2', { status: 'running' });
  app.resetStats();
  app.call('runIssueCheck_', new Date(now.getTime() + 300000));
  if (!app.stats.mail.some((m) => m.to === 'mimi@moveinsync.com' && /^Resolved/.test(m.subject))) throw new Error('the requester was not told it was resolved');
});
// ───── GATES: pinned. These exist because senders were burning the sending infrastructure before this tool.
// A change to any of them must be a deliberate edit of THIS test, in review — never a side effect of a UI change.
check('GATE values are pinned: window, caps ramp, test-send age, bounce limit, retries, single-touch', () => {
  const app = createFakeApps();
  const v = (code) => app.eval(`JSON.stringify(${code})`);
  const expect = (label, code, want) => { const got = JSON.parse(v(code)); if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${label} changed: ${JSON.stringify(got)} (pinned ${JSON.stringify(want)})`); };
  expect('send window', 'SEND_WINDOW', { startHour: 9, endHour: 17 });
  expect('daily cap ramp', 'DAILY_CAP_RAMP', [{ afterDays: 0, cap: 10 }, { afterDays: 7, cap: 15 }, { afterDays: 14, cap: 20 }]);
  expect('bounce halt', 'GOVERNANCE.bounceRateHaltPct', 3);
  expect('complaint halt', 'GOVERNANCE.complaintRateHaltPct', 0.1);
  expect('test send must be younger than (hours)', 'GOVERNANCE.seedSendMaxAgeHours', 24);
  expect('max send attempts', 'GOVERNANCE.maxSendAttempts', 3);
  expect('multi-touch stays off until replies can be detected', 'ALLOW_MULTI_TOUCH', false);
  const caps = JSON.parse(v('DAILY_CAP_RAMP')).map((r) => r.cap);
  if (Math.max(...caps) > 20) throw new Error('a daily cap above 20 per sender');
});
check('GATE: only five go first, and the rest wait for a release', () => {
  const app = createFakeApps(); app.bootstrap();
  const many = Array.from({ length: 40 }, (_, i) => ({ id: 'r' + i, assigned_sender: 'a@x.com' }));
  if (app.call('pickCanary_', many, 5).length !== 5) throw new Error('the first batch is not five');
  const w = issueWorld_(); // reuses a populated fake
  w.app.insert('Senders', [w.sender('a@moveinsync.com')]);
  w.app.insert('Delegations', [{ id: 'd', requested_by: 'a@moveinsync.com', delegator_email: 'a@moveinsync.com', status: 'approved', approval_mode: 'blanket' }]);
  w.app.insert('Campaigns', [w.camp('c1', { status: 'preflight_passed', sender_pool: 'a@moveinsync.com', subject: 'Hi {{firstName}}', preheader: 'p',
    body_source: '<p>Hi {{firstName}}</p><p>{{unsubscribe}}</p>', seed_passed_at: new Date() })]); // the real clock: launch compares it with Date.now()
  w.app.insert('Recipients', Array.from({ length: 30 }, (_, i) => ({ id: 'c1-r' + i, campaign_id: 'c1', email: `p${i}@example.com`, first_name: 'P', last_name: 'X', company: 'C',
    title: 'T', assigned_sender: 'a@moveinsync.com', status: 'queued', custom: {} })));
  w.app.call('launchCampaignCanary', 'c1');
  if (w.app.rows('Queue').length !== 5) throw new Error('launch scheduled ' + w.app.rows('Queue').length + ' instead of 5');
  if (w.app.rows('Recipients').filter((r) => r.status === 'queued').length !== 25) throw new Error('the other 25 were not held back');
});
check('GATE: a launch needs a test send from the last 24 hours, and preflight must pass', () => {
  const mk = (seedAgeHours, bodySource) => {
    const w = issueWorld_();
    w.app.insert('Senders', [w.sender('a@moveinsync.com')]);
    w.app.insert('Delegations', [{ id: 'd', requested_by: 'a@moveinsync.com', delegator_email: 'a@moveinsync.com', status: 'approved', approval_mode: 'blanket' }]);
    w.app.insert('Campaigns', [w.camp('c1', { status: 'preflight_passed', sender_pool: 'a@moveinsync.com', subject: 'Hi {{firstName}}', preheader: 'p',
      body_source: bodySource, seed_passed_at: new Date(Date.now() - seedAgeHours * 3600000) })]);
    w.app.insert('Recipients', [{ id: 'c1-r1', campaign_id: 'c1', email: 'p@example.com', first_name: 'P', last_name: 'X', company: 'C', title: 'T', assigned_sender: 'a@moveinsync.com', status: 'queued', custom: {} }]);
    return w.app;
  };
  const GOOD = '<p>Hi {{firstName}}</p><p>{{unsubscribe}}</p>';
  const refuses = (app, why) => { try { app.call('launchCampaignCanary', 'c1'); } catch (e) { return new RegExp(why, 'i').test(e.message); } return false; };
  mk(1, GOOD).call('launchCampaignCanary', 'c1');                                          // fresh test send: allowed
  if (!refuses(mk(25, GOOD), 'seed|re-seed|freshness')) throw new Error('a 25-hour-old test send was accepted');
  if (!refuses(mk(1, '<p>Hi {{firstName}}</p>'), 'Preflight')) throw new Error('a body with no unsubscribe line was launched');
  if (!refuses(mk(1, GOOD + '<img src="https://x/y.png">'), 'Preflight')) throw new Error('an image in a first email was launched');
  if (!refuses(mk(1, GOOD + '<a href="https://a.com/1">a</a><a href="https://a.com/2">b</a>'), 'Preflight')) throw new Error('two links in a first email were launched');
});
check('GATE (gateway, run for real): the kill switch stops every job, and a sender can never be handed more than the day\'s cap', () => {
  const gw = createFakeApps({ project: 'gateway' }); gw.bootstrap();
  const SECRET = 'k'; const email = 'a@moveinsync.com';
  gw.insert('Senders', [{ email, display_name: 'A', status: 'active', secret_hash: gw.call('sha256Hex_', SECRET), timezone: 'Asia/Kolkata',
    ramp_start_date: new Date(Date.now() - 30 * 864e5), last_heartbeat: new Date(), sends_expire_at: '' }]);
  gw.insert('Campaigns', [{ id: 'c1', name: 'T', status: 'running', subject: 'Hi {{firstName}}', preheader: 'p', body_source: '<p>x {{unsubscribe}}</p>', sender_pool: email, tz_mode: 'sender' }]);
  const due = new Date(Date.now() - 3600000);
  gw.insert('Recipients', Array.from({ length: 30 }, (_, i) => ({ id: 'c1-r' + i, campaign_id: 'c1', email: `p${i}@example.com`, first_name: 'P', status: 'scheduled', custom: {} })));
  gw.insert('Queue', Array.from({ length: 30 }, (_, i) => ({ id: `c1-r${i}-q`, campaign_id: 'c1', recipient_id: 'c1-r' + i, sender_email: email, due_at_utc: due, status: 'pending', attempts: 0 })));
  // 30 emails are an hour overdue. One check-in is handed ONE, never the backlog (the first live test sent six in 19 seconds).
  const got = gw.call('pollDueJobs', email, SECRET);
  if (got.length !== 1) throw new Error('an overdue backlog must drain one email per check-in, got ' + got.length + ' in one go');
  // it has just gone out: a second check-in straight away (someone pressing the "check now" link) is handed nothing
  gw.call('updateRow_', 'Queue', got[0].queueId, { status: 'sent', sent_at: new Date() });
  if (gw.call('pollDueJobs', email, SECRET).length !== 0) throw new Error('a second email was handed out seconds after the last one');
  // once the gap has passed, the next one is handed out
  const gapMs = gw.eval('GOVERNANCE.minSendGapMinutes') * 60000 + 1000;
  gw.call('updateRow_', 'Queue', got[0].queueId, { sent_at: new Date(Date.now() - gapMs) });
  if (gw.call('pollDueJobs', email, SECRET).length !== 1) throw new Error('nothing was handed out after the gap had passed');
  // the day's cap still holds: with 20 sent today, nothing more
  const sentIds = gw.rows('Queue').filter((q) => q.status === 'pending').slice(0, 19).map((q) => q.id);
  sentIds.forEach((id) => gw.call('updateRow_', 'Queue', id, { status: 'sent', sent_at: new Date(Date.now() - gapMs) }));
  const later = gw.call('pollDueJobs', email, SECRET).length;
  if (later !== 0) throw new Error('with 20 sent today nothing more is allowed, got ' + later);
  // kill switch: nothing at all
  gw.insert('Control', [{ key: 'kill_switch', value: 'on', updated_at: new Date(), updated_by: 'test' }]);
  if (gw.call('pollDueJobs', email, SECRET).length !== 0) throw new Error('jobs were handed out with the kill switch on');
});
check('GATE: opted-out addresses are never imported or attached, and never handed to an agent to send', () => {
  const app = seededCampaign_();
  app.insert('Suppression', [{ email: 'gone@example.com', reason: 'unsubscribe', source: 't', added_at: new Date() }]);
  const r = app.call('importRecipientsCsv', 'c1', 'email,first_name\ngone@example.com,G\nok@example.com,O\n');
  if (r.suppressed !== 1 || r.imported !== 1) throw new Error('an opted-out address was imported: ' + JSON.stringify(r));
  const gw = createFakeApps({ project: 'gateway' }); gw.bootstrap();
  const SECRET = 'k'; const email = 'a@moveinsync.com';
  gw.insert('Senders', [{ email, display_name: 'A', status: 'active', secret_hash: gw.call('sha256Hex_', SECRET), timezone: 'Asia/Kolkata',
    ramp_start_date: new Date(Date.now() - 30 * 864e5), last_heartbeat: new Date(), sends_expire_at: '' }]);
  gw.insert('Campaigns', [{ id: 'c1', name: 'T', status: 'running', subject: 's', preheader: 'p', body_source: 'b {{unsubscribe}}', sender_pool: email, tz_mode: 'sender' }]);
  gw.insert('Recipients', [{ id: 'c1-r1', campaign_id: 'c1', email: 'gone@example.com', status: 'scheduled', custom: {} }]);
  gw.insert('Queue', [{ id: 'c1-r1-q', campaign_id: 'c1', recipient_id: 'c1-r1', sender_email: email, due_at_utc: new Date(Date.now() - 60000), status: 'pending', attempts: 0 }]);
  gw.insert('Suppression', [{ email: 'gone@example.com', reason: 'unsubscribe', source: 't', added_at: new Date() }]);
  if (gw.call('pollDueJobs', email, SECRET).length !== 0) throw new Error('a suppressed address was handed to an agent');
  if (gw.rows('Queue')[0].status !== 'cancelled') throw new Error('the pending send to a suppressed address was not cancelled');
});
check('Excel files: the first sheet is read the way Excel wrote it, and a dropped .xlsx becomes a saved list', () => {
  const buf = readFileSync('test/fixtures/contacts.xlsx');
  const app = seededCampaign_();
  const b64 = buf.toString('base64');
  // the workbook's FIRST sheet is worksheets/sheet2.xml (sheet1.xml is a decoy tab): the relationships must be followed
  const csv = app.call('xlsxBase64ToCsv_', b64);
  if (/WRONG SHEET/.test(csv)) throw new Error('read the wrong tab instead of following the workbook');
  const lines = csv.split('\n');
  if (lines[0] !== 'Email,First Name,Company Name,Job Title,Region') throw new Error('headings wrong: ' + lines[0]);
  if (!lines[1].includes('"Acme & Sons"') && !lines[1].includes('Acme & Sons')) throw new Error('an XML entity was not decoded: ' + lines[1]);
  if (!lines[2].includes('Rich Text Co')) throw new Error('rich text (two runs) was not joined: ' + lines[2]);
  if (!/^bad@example.com,,Rich Text Co,Head of Ops,12$/.test(lines[2])) throw new Error('a sparse row (missing cell) shifted columns: ' + lines[2]);
  if (!lines[3].startsWith('dev@example.com,Dev,,Head of Fleet')) throw new Error('an inline-string cell / skipped column was wrong: ' + lines[3]);
  // through the saved-list path: aliases, dedupe (DEV@ = dev@), invalid, and the extra column kept as a merge field
  const made = app.call('createListFromFile', 'From Excel', 'contacts.xlsx', 'xlsx', b64);
  if (made.saved !== 3 || made.duplicates !== 1 || made.invalid !== 1) throw new Error('counts wrong: ' + JSON.stringify(made));
  const m = app.rows('ListMembers').find((x) => x.email === 'asha.k@example.com');
  if (m.company !== 'Acme & Sons' || m.title !== 'CTO' || m.custom.Region !== 'South') throw new Error('member fields wrong: ' + JSON.stringify(m));
  // friendly failures
  const msg = (fn) => { try { fn(); return ''; } catch (e) { return e.message; } };
  if (!/real Excel/.test(msg(() => app.call('createListFromFile', 'X', 'x.xlsx', 'xlsx', Buffer.from('not a zip at all').toString('base64')))))
    throw new Error('a non-Excel file did not get a plain-English error');
  if (!/email column/.test(msg(() => app.call('createListFromFile', 'Y', 'y.csv', 'csv', 'Name,Company\nA,B\n'))))
    throw new Error('a file with no email column did not get a plain-English error');
  if (!/empty/.test(msg(() => app.call('createListFromFile', 'Z', 'z.csv', 'csv', '   '))))
    throw new Error('an empty file did not get a plain-English error');
});
check('lists: summary says it in numbers, verification happens on the list, and verified-bad addresses are left out', () => {
  const app = seededCampaign_();
  app.state.props.set('REOON_API_KEY', 'k'); app.state.props.set('REOON_ENABLED', 'true');
  app.sandbox.UrlFetchApp = { fetchAll: (reqs) => reqs.map((r) => {
    const n = Number(decodeURIComponent(r.url).match(/person(\d+)@/)[1]);
    return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ status: n % 5 === 0 ? 'invalid' : 'safe' }) };
  }) };
  const made = app.call('createListFromCsv', 'L', bigCsv_(100), 'l.csv');
  app.insert('Suppression', [{ email: 'person1@example.com', reason: 'unsubscribe', source: 't', added_at: new Date() }]);
  let sum = app.call('listSummary', made.id);
  if (sum.unverified !== 100 || sum.total !== 100 || sum.suppressed !== 1 || !sum.verificationOn) throw new Error('summary before verifying: ' + JSON.stringify(sum));
  const r = app.call('verifyListWithReoon', made.id);
  if (r.checked !== 100 || r.remaining !== 0) throw new Error('did not verify everyone: ' + JSON.stringify(r));
  sum = app.call('listSummary', made.id);
  if (sum.risky !== 20 || sum.safe !== 80 || sum.unverified !== 0) throw new Error('summary after verifying: ' + JSON.stringify(sum));
  if (sum.sendable !== 100 - 1 - 20) throw new Error('"people who will actually get it" should be total - opted out - risky: ' + sum.sendable);
  if (app.call('verifyListWithReoon', made.id).checked !== 0) throw new Error('a second run re-checked (and re-billed) everyone');
  // attaching leaves the verified-bad out, and says so
  const att = app.call('attachListToCampaign', made.id, 'c1');
  if (att.risky !== 20 || att.suppressed !== 1 || att.added !== 79) throw new Error('attach did not skip the risky ones: ' + JSON.stringify(att));
  if (app.rows('Recipients').some((x) => Number(x.email.match(/person(\d+)@/)[1]) % 5 === 0)) throw new Error('a verified-bad address reached the campaign');
});
check('the simple editor: anything but a short allowlist is dropped, links must be safe, and the opt-out line is added once', () => {
  const ctx = vm.createContext({});
  vm.runInContext(readFileSync('shared/HtmlImport.gs', 'utf8'), ctx);
  const dirty = '<div onclick="x()">Hi <b style="color:red">there</b></div><script>alert(1)</script>'
    + '<p><a href="javascript:evil()">bad</a> <a href="https://ok.com/x" target="_blank" onclick="y()">ok</a></p>'
    + '<span style="font-size:99px">keep this text</span><img src="x" onerror="z()"><table><tr><td>cell text</td></tr></table>'
    + '<style>p{display:none}</style><iframe src="https://evil"></iframe><p>&nbsp;</p>';
  const clean = ctx.sanitizeSimpleHtml_(dirty);
  ['<script', 'onclick', 'onerror', 'style', '<img', '<table', '<td', '<span', '<iframe', 'javascript:', 'target=', 'alert(', 'display:none'].forEach((bad) => {
    if (clean.toLowerCase().includes(bad)) throw new Error('survived the simple editor: ' + bad + ' in ' + clean);
  });
  if (!clean.includes('<p>Hi <strong>there</strong></p>')) throw new Error('lost real content: ' + clean);
  if (!clean.includes('keep this text') || !clean.includes('cell text')) throw new Error('dropped text it should have kept: ' + clean);
  if (!clean.includes('<a href="https://ok.com/x">ok</a>')) throw new Error('a safe link was damaged: ' + clean);
  if (clean.includes('href="javascript')) throw new Error('an unsafe link survived');
  if (/<p>\s*<\/p>/.test(clean)) throw new Error('an empty paragraph survived');
  const once = ctx.withComplianceFooter_(clean);
  if ((once.match(/\{\{unsubscribe\}\}/g) || []).length !== 1 || !/Bengaluru/.test(once)) throw new Error('footer not added exactly once');
  if (ctx.withComplianceFooter_(once) !== once) throw new Error('the footer was added twice');
});
check('the Checks step says each guardrail in plain English, and blocks exactly what the server would refuse', () => {
  const me = 'vyom.chopra@moveinsync.com';
  const app = seededCampaign_([me, 'asha@moveinsync.com']);
  app.insert('Delegations', []);   // seededCampaign_ already made blanket delegations for both
  const csv = 'Email,First Name\n' + Array.from({ length: 100 }, (_, i) => `person${i}@example.com,P${i}`).join('\n');
  const list = app.call('createListFromCsv', 'L', csv, 'l.csv');
  app.insert('Suppression', [1, 2, 3, 4, 5].map((n) => ({ email: `person${n}@example.com`, reason: 'unsubscribe', source: 't', added_at: new Date() })));
  const input = { subject: 'Quick note, {{firstName}}', preheader: 'A thought', bodySource: '<p>Hi {{firstName}},</p><p>Hello there.</p><p>Write to {{unsubscribe}} to stop.</p>',
    senderPool: [me, 'asha@moveinsync.com', 'newbie@moveinsync.com'], listId: list.id };
  let r = app.call('reviewDraft', input);
  const text = (id) => (r.checks.find((c) => c.id === id) || {}).text || '';
  const level = (id) => (r.checks.find((c) => c.id === id) || {}).level;
  if (!/95 of 100 people will get this.*5 people asked not to be emailed/.test(text('list'))) throw new Error('list line: ' + text('list'));
  if (!/pressing Send is your approval/.test(text('sender:' + me))) throw new Error('self: ' + text('sender:' + me));
  if (!/already said yes/.test(text('sender:asha@moveinsync.com'))) throw new Error('blanket: ' + text('sender:asha@moveinsync.com'));
  if (!/isn't set up yet.*invitation/.test(text('sender:newbie@moveinsync.com'))) throw new Error('new: ' + text('sender:newbie@moveinsync.com'));
  if (!/working day.*finishing around \d{4}-\d{2}-\d{2}/.test(text('schedule'))) throw new Error('schedule: ' + text('schedule'));
  if (r.estimate.finishesOn && [0, 6].includes(new Date(r.estimate.finishesOn + 'T12:00:00Z').getUTCDay())) throw new Error('finish date falls on a weekend: ' + r.estimate.finishesOn);
  if (level('verify') !== 'warn' || !/switched off for now.*may bounce/.test(text('verify'))) throw new Error('unverified list should warn honestly: ' + text('verify'));
  if (!r.ok) throw new Error('a fine campaign was blocked: ' + JSON.stringify(r.checks.filter((c) => c.level === 'block')));
  if (!/9am–5pm India time/.test(text('window')) || !/five|few first/.test(text('first5')) || !/One email per person/.test(text('single'))) throw new Error('missing the how-it-goes-out facts');

  // each blocking problem shows up as a block, in words
  const blocked = (patch, id) => { const x = app.call('reviewDraft', { ...input, ...patch }); return x.checks.find((c) => c.id === id && c.level === 'block') && !x.ok; };
  if (!blocked({ bodySource: '<p>Hi {{firstName}}</p>' }, 'unsubscribe_present')) throw new Error('no opt-out line was not blocked');
  if (!blocked({ bodySource: input.bodySource + '<img src="https://x/y.png">' }, 'no_images_first_touch')) throw new Error('an image was not blocked');
  if (!blocked({ subject: 'About [[the thing]]' }, 'template_placeholders_filled')) throw new Error('leftover fill-in text was not blocked');
  if (!blocked({ listId: '' }, 'list')) throw new Error('no list was not blocked');
  if (!blocked({ senderPool: [] }, 'senders')) throw new Error('no sender was not blocked');
  // checking addresses is switched on: an unchecked list is blocked; once checked, risky ones are named
  app.state.props.set('REOON_API_KEY', 'k'); app.state.props.set('REOON_ENABLED', 'true');
  app.sandbox.UrlFetchApp = { fetchAll: (reqs) => reqs.map((q) => { const n = Number(decodeURIComponent(q.url).match(/person(\d+)@/)[1]);
    return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ status: n % 10 === 0 ? 'invalid' : 'safe' }) }; }) };
  r = app.call('reviewDraft', input);
  if (level('verify') !== 'block' || r.ok) throw new Error('an unchecked list was allowed through while checking is on');
  app.call('verifyListWithReoon', list.id);
  r = app.call('reviewDraft', input);
  if (!r.ok || !/look risky and are being left out/.test(text('verify'))) throw new Error('after checking: ' + text('verify') + ' ok=' + r.ok);
  if (!/85 of 100 people will get this/.test(text('list'))) throw new Error('after checking, the count should drop the risky and opted-out: ' + text('list'));
});
check('Send refuses an unchecked list when checking is on (before creating anything), and the simple editor\'s body is cleaned and given an opt-out line', () => {
  const me = 'vyom.chopra@moveinsync.com';
  const app = seededCampaign_([me]);
  app.rows('Campaigns'); // c1 from the helper exists; use a clean slate for the count below
  const list = app.call('createListFromCsv', 'L', bigCsv_(30), 'l.csv');
  app.state.props.set('REOON_API_KEY', 'k'); app.state.props.set('REOON_ENABLED', 'true');
  app.sandbox.UrlFetchApp = { fetchAll: (reqs) => reqs.map(() => ({ getResponseCode: () => 200, getContentText: () => JSON.stringify({ status: 'safe' }) })) };
  const before = app.rows('Campaigns').length;
  const input = { name: 'N', subject: 'Hi {{firstName}}', preheader: 'p', bodyMode: 'simple', senderPool: [me], listId: list.id, tzMode: 'sender',
    bodySource: '<div>Hello {{firstName}}</div><script>alert(1)</script><p><b>Bold</b> ask.</p>' };
  let msg = ''; try { app.call('startAutoCampaign', input); } catch (e) { msg = e.message; }
  if (!/Check this list's addresses first/.test(msg)) throw new Error('an unchecked list was sent: ' + msg);
  if (app.rows('Campaigns').length !== before) throw new Error('a refusal left a half-made campaign behind');
  app.call('verifyListWithReoon', list.id);
  const r = app.call('startAutoCampaign', input);
  if (!r.started) throw new Error('did not start: ' + JSON.stringify(r));
  const body = app.rows('Campaigns').find((c) => c.id === r.campaignId).body_source;
  if (/script|<div/.test(body) || !body.includes('<strong>Bold</strong>') || (body.match(/\{\{unsubscribe\}\}/g) || []).length !== 1)
    throw new Error('the stored body was not cleaned / given exactly one opt-out line: ' + body);
});
check('every function in gateway/AgentApi.gs is sender-gated by requireSender_(), except the pre-registration paths', () => {
  // Two kinds of deliberate exception, both for the same structural reason:
  // there is no Senders row to check a secret against yet.
  //
  //   registerSender  — self-onboarding; the freshly-generated secret itself
  //                     is what proves legitimacy, guarded by SENDER_POOL.
  //   lookup/approve/denyDelegation — the delegator has not been registered
  //                     yet; approving is what registers them. Guarded by the
  //                     single-use claim token instead, which is asserted
  //                     below rather than merely assumed.
  const TOKEN_GATED = new Set(['lookupDelegation', 'approveDelegation', 'denyDelegation']);
  const EXEMPT = new Set(['registerSender', ...TOKEN_GATED]);
  const src = readFileSync('gateway/AgentApi.gs', 'utf8');
  const fns = extractFunctions_(src);
  const unguarded = fns.filter(f =>
    !f.name.endsWith('_') && !EXEMPT.has(f.name) && !f.body.includes('requireSender_('));
  if (unguarded.length) throw new Error('missing sender auth in: ' + unguarded.map(f => f.name).join(', '));

  const tokenless = fns.filter(f => TOKEN_GATED.has(f.name)
    && !(f.body.includes('findDelegationByToken_(') && f.body.includes('requireDelegator_(')));
  if (tokenless.length)
    throw new Error('exempt from requireSender_() but not actually token-gated: ' + tokenless.map(f => f.name).join(', '));
});

/** Loads shared/Csv.gs + shared/Schedule.gs, stubbing Utilities.formatDate via real Intl timezone conversion. */
function loadSharedSchedule_() {
  const ctx = {
    Utilities: {
      formatDate: (date, timeZone, pattern) => {
        // Only the one pattern this codebase actually uses is supported here.
        if (pattern !== "yyyy-MM-dd'T'HH:mm:ss") throw new Error('unsupported pattern in test stub: ' + pattern);
        const parts = new Intl.DateTimeFormat('en-US', {
          timeZone, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', second: '2-digit',
        }).formatToParts(date).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
        const hour = parts.hour === '24' ? '00' : parts.hour;
        return `${parts.year}-${parts.month}-${parts.day}T${hour}:${parts.minute}:${parts.second}`;
      },
    },
  };
  vm.createContext(ctx);
  const src = ['shared/Csv.gs', 'shared/Schedule.gs'].map(f => readFileSync(f, 'utf8')).join('\n');
  vm.runInContext(src, ctx);
  return ctx;
}

// --- Stage 1: MergeEngine + Renderer, run for real inside a VM sandbox ---

check('merge-tag hard-fail blocks send on missing token', () => {
  const ctx = loadSharedRenderer_();
  const recipient = { first_name: 'Priya', company: 'Acme Corp', custom: {} };
  // title is deliberately absent — {{title}} must not silently render blank
  let threw = false;
  try {
    ctx.render_('<p>Hi {{firstName}}, saw you\'re {{title}} at {{company}}.</p>', recipient);
  } catch (e) {
    threw = /title/.test(e.message);
  }
  if (!threw) throw new Error('missing {{title}} did not hard-fail the render');
});

check('renderer succeeds and derives correct text when every token resolves', () => {
  const ctx = loadSharedRenderer_();
  const recipient = { first_name: 'Priya', title: 'VP Eng', company: 'Acme Corp', custom: {} };
  const out = ctx.render_('<p>Hi {{firstName}}, saw you\'re {{title}} at {{company}}.</p>', recipient);
  if (!out.html.includes('Priya') || !out.html.includes('VP Eng')) throw new Error('merge did not apply to html');
  if (out.text !== "Hi Priya, saw you're VP Eng at Acme Corp." )
    throw new Error('unexpected plain-text derivation: ' + JSON.stringify(out.text));
});

check('merge values are HTML-escaped by default — CSV input cannot inject markup', () => {
  const ctx = loadSharedRenderer_();
  const recipient = {
    first_name: 'Sam', title: 'VP', custom: {},
    company: '<script>alert(1)</script> & "quoted"',
  };
  const out = ctx.render_('<p>Hi {{firstName}}, at {{company}}.</p>', recipient, { unsubscribe: 'x@y.com' });
  if (out.html.includes('<script>')) throw new Error('SCRIPT TAG SURVIVED ESCAPING — CSV input can inject markup into mail sent as an exec');
  if (!out.html.includes('&lt;script&gt;')) throw new Error('script tag was not escaped to entities');
  if (!out.html.includes('&amp;')) throw new Error('ampersand was not escaped');
  // htmlToText_ decodes entities, so the reader of the plain-text part sees the literal original.
  if (!out.text.includes('<script>alert(1)</script>')) throw new Error('plain-text part should show the original characters, decoded');
});

check('{{{token}}} inserts raw HTML — the explicit, opt-in escape hatch', () => {
  const ctx = loadSharedRenderer_();
  const recipient = { first_name: 'Sam', custom: { intro_html: '<strong>scaling</strong>' } };
  const out = ctx.render_('<p>{{firstName}} is {{{intro_html}}}.</p>', recipient, { unsubscribe: 'x@y.com' });
  if (!out.html.includes('<strong>scaling</strong>')) throw new Error('raw token was escaped — {{{ }}} must insert markup verbatim');
});

check('subject merging does not HTML-escape (escape:false)', () => {
  const ctx = loadSharedRenderer_();
  const data = ctx.mergeDataForRecipient_({ company: 'Smith & Jones', custom: {} }, {});
  const subject = ctx.applyMerge_('A note for {{company}}', data, { escape: false });
  if (subject !== 'A note for Smith & Jones')
    throw new Error('subject should stay literal, got: ' + subject);
});

check('preheader is hidden, escaped, and padded against body bleed-through', () => {
  const ctx = loadSharedRenderer_();
  const recipient = { first_name: 'Sam', custom: {} };
  const out = ctx.render_('<p>Hi {{firstName}}.</p>', recipient, { unsubscribe: 'x@y.com' },
    { preheader: 'A note about <Acme>' });
  if (!/display:none/.test(out.html)) throw new Error('preheader block is not hidden');
  if (!/mso-hide:all/.test(out.html)) throw new Error('preheader lacks the Outlook hide rule');
  if (out.html.includes('<Acme>')) throw new Error('preheader was not escaped');
  if (!/&zwnj;/.test(out.html)) throw new Error('no padding — the client will pull body text into the preview');
  if (out.text.includes('A note about')) throw new Error('preheader leaked into the plain-text part');
});

check('{{unsubscribe}} resolves from send-time extras, not from the recipient row', () => {
  const ctx = loadSharedRenderer_();
  const recipient = { first_name: 'Priya', title: 'VP Eng', company: 'Acme Corp', custom: {} };
  const source = '<p>Hi {{firstName}}.</p><p>Opt out: {{unsubscribe}}</p>';

  // Without extras it must hard-fail rather than render a blank opt-out line —
  // a footer reading "Opt out:" with nothing after it is a compliance failure.
  let threw = false;
  try { ctx.render_(source, recipient); } catch (e) { threw = /unsubscribe/.test(e.message); }
  if (!threw) throw new Error('missing {{unsubscribe}} did not hard-fail');

  const out = ctx.render_(source, recipient, { unsubscribe: 'jane+unsub@moveinsync.com' });
  if (!out.html.includes('jane+unsub@moveinsync.com')) throw new Error('extras did not reach the rendered html');
  if (!out.text.includes('jane+unsub@moveinsync.com')) throw new Error('extras did not reach the plain-text part');
});

check('extras cannot silently overwrite a recipient field with a stale value', () => {
  const ctx = loadSharedRenderer_();
  const recipient = { first_name: 'Priya', title: 'VP Eng', company: 'Acme Corp', custom: {} };
  // Documented precedence: extras win. This test pins that behaviour so a
  // future change to the merge order is a deliberate, visible decision.
  const data = ctx.mergeDataForRecipient_(recipient, { company: 'Override Inc' });
  if (data.company !== 'Override Inc') throw new Error('extras should take precedence over recipient fields');
  if (data.firstName !== 'Priya') throw new Error('extras clobbered an unrelated field');
});

check('rendered HTML under MAX_HTML_BYTES on a representative body', () => {
  const ctx = loadSharedRenderer_();
  const recipient = { first_name: 'Priya', title: 'VP Eng', company: 'Acme Corp', custom: {} };
  const out = ctx.render_('<p>Hi {{firstName}}, quick note re {{company}}.</p>'.repeat(1), recipient);
  const MAX = 102 * 1024;
  if (out.bytes >= MAX) throw new Error(`${out.bytes} bytes >= ${MAX} cap`);
});

check('renderer output identical across repeated calls with identical input (determinism)', () => {
  const ctx = loadSharedRenderer_();
  const recipient = { first_name: 'Priya', title: 'VP Eng', company: 'Acme Corp', custom: {} };
  const source = '<p>Hi {{firstName}}, from {{company}}.</p>';
  const a = ctx.render_(source, recipient);
  const b = ctx.render_(source, recipient);
  if (a.html !== b.html || a.text !== b.text) throw new Error('render_ is non-deterministic');
});

// --- Stage 3: CSV parsing, cap ramp, business-day math, timezone conversion ---

check('CSV parser handles quoted commas and preserves unknown columns', () => {
  const ctx = loadSharedSchedule_();
  const rows = ctx.parseCsv_('email,first_name,company\n"a@x.com",Sam,"Acme, Inc."\nb@x.com,Jo,Beta Corp');
  if (rows.length !== 2) throw new Error('expected 2 rows, got ' + rows.length);
  if (rows[0].company !== 'Acme, Inc.') throw new Error('quoted comma mangled: ' + JSON.stringify(rows[0]));
  if (rows[1].email !== 'b@x.com') throw new Error('unquoted row mangled: ' + JSON.stringify(rows[1]));
});

check('isValidEmail_ rejects obviously malformed addresses', () => {
  const ctx = loadSharedSchedule_();
  if (!ctx.isValidEmail_('a@b.com')) throw new Error('valid address rejected');
  if (ctx.isValidEmail_('not-an-email') || ctx.isValidEmail_('a@b') || ctx.isValidEmail_(''))
    throw new Error('malformed address accepted');
});

check('stickySenderForEmail_ is deterministic and pool-stable', () => {
  const ctx = loadSharedSchedule_();
  const pool = ['a@x.com', 'b@x.com', 'c@x.com'];
  const first = ctx.stickySenderForEmail_('prospect@acme.com', pool);
  for (let i = 0; i < 5; i++) {
    if (ctx.stickySenderForEmail_('prospect@acme.com', pool) !== first)
      throw new Error('sticky assignment changed across calls');
  }
});

check('capForSenderToday_ follows the 10 -> 15 -> 20 ramp and respects the override ceiling', () => {
  const ctx = loadSharedSchedule_();
  const ramp = [{ afterDays: 0, cap: 10 }, { afterDays: 7, cap: 15 }, { afterDays: 14, cap: 20 }];
  const start = new Date('2026-01-01T00:00:00Z');
  const day = (n) => new Date(start.getTime() + n * 86400000);
  if (ctx.capForSenderToday_(start, day(0), ramp, null) !== 10) throw new Error('day 0 should be cap 10');
  if (ctx.capForSenderToday_(start, day(7), ramp, null) !== 15) throw new Error('day 7 should be cap 15');
  if (ctx.capForSenderToday_(start, day(14), ramp, null) !== 20) throw new Error('day 14 should be cap 20');
  // an admin's own limit for a sender wins over the ramp, up or down, but never above the hard maximum of 200
  ctx.GOVERNANCE = { maxDailyCapOverride: 200 };
  if (ctx.capForSenderToday_(start, day(0), ramp, 150) !== 150) throw new Error('an admin limit of 150 should apply even on day 0');
  if (ctx.capForSenderToday_(start, day(30), ramp, 200) !== 200) throw new Error('200 is allowed');
  if (ctx.capForSenderToday_(start, day(30), ramp, 5000) !== 200) throw new Error('a limit above 200 must clamp to 200');
  if (ctx.capForSenderToday_(start, day(30), ramp, 5) !== 5) throw new Error('a lower limit should apply');
  ['', 0, -3, 'abc'].forEach((junk) => { if (ctx.capForSenderToday_(start, day(30), ramp, junk) !== 20) throw new Error('a junk limit (' + JSON.stringify(junk) + ') must fall back to the ramp'); });
});

check('businessDayOffset_ skips weekends', () => {
  const ctx = loadSharedSchedule_();
  const friday = new Date('2026-01-02T00:00:00'); // a Friday
  const next = ctx.businessDayOffset_(friday, 1);
  if (next.getDay() !== 1) throw new Error('expected Monday (day 1), got day ' + next.getDay());
});

check('scheduleSlotForIndex_ rolls to the next day when a day\'s cap is exhausted', () => {
  const ctx = loadSharedSchedule_();
  const capLookup = () => 10; // constant cap of 10/day
  const first = ctx.scheduleSlotForIndex_(9, capLookup);   // last slot of day 0
  const second = ctx.scheduleSlotForIndex_(10, capLookup); // first slot of day 1
  if (first.dayOffset !== 0 || first.slotIndex !== 9) throw new Error('index 9 misscheduled: ' + JSON.stringify(first));
  if (second.dayOffset !== 1 || second.slotIndex !== 0) throw new Error('index 10 misscheduled: ' + JSON.stringify(second));
});

check('zonedTimeToUtc_ converts IST (UTC+5:30, no DST) correctly', () => {
  const ctx = loadSharedSchedule_();
  // 09:00 IST on 2026-06-15 must be 03:30 UTC the same day.
  const utc = ctx.zonedTimeToUtc_(2026, 5, 15, 9, 0, 'Asia/Kolkata', ctx.formatInZoneViaUtilities_);
  const expected = new Date(Date.UTC(2026, 5, 15, 3, 30, 0));
  if (Math.abs(utc.getTime() - expected.getTime()) > 1000)
    throw new Error(`expected ${expected.toISOString()}, got ${utc.toISOString()}`);
});

check('isWithinSendWindow_ correctly bounds the 09:00-17:00 window', () => {
  const ctx = loadSharedSchedule_();
  const window = { startHour: 9, endHour: 17 };
  // Build explicit UTC instants for 08:59 / 09:00 / 16:59 / 17:00 IST (IST = UTC+5:30).
  const istToUtc = (h, m) => new Date(Date.UTC(2026, 5, 15, h, m) - (5 * 60 + 30) * 60000);
  if (ctx.isWithinSendWindow_(istToUtc(8, 59), 'Asia/Kolkata', window, ctx.formatInZoneViaUtilities_)) throw new Error('08:59 IST should be outside window');
  if (!ctx.isWithinSendWindow_(istToUtc(9, 0), 'Asia/Kolkata', window, ctx.formatInZoneViaUtilities_)) throw new Error('09:00 IST should be inside window');
  if (!ctx.isWithinSendWindow_(istToUtc(16, 59), 'Asia/Kolkata', window, ctx.formatInZoneViaUtilities_)) throw new Error('16:59 IST should be inside window');
  if (ctx.isWithinSendWindow_(istToUtc(17, 0), 'Asia/Kolkata', window, ctx.formatInZoneViaUtilities_)) throw new Error('17:00 IST should be outside window (end exclusive)');
});

check('fixed interval anchors on launch time, so a mid-window launch starts now', () => {
  const ctx = loadSharedSchedule_();
  // Two sends, 5 minutes apart, launched 80 minutes into the window.
  if (ctx.fixedIntervalMinutes_(0, 5, 80) !== 80) throw new Error('first send should be at the anchor, not the window start');
  if (ctx.fixedIntervalMinutes_(1, 5, 80) !== 85) throw new Error('second send should be exactly one interval later');
  // Later days start at the top of the window.
  if (ctx.fixedIntervalMinutes_(0, 5, 0) !== 0) throw new Error('with no anchor the first send is at the window start');
});

check('slotsPerWindow_ caps how many sends an interval physically allows in a day', () => {
  const ctx = loadSharedSchedule_();
  const windowMinutes = 8 * 60;
  if (ctx.slotsPerWindow_(60, windowMinutes) !== 9) throw new Error('hourly spacing should fit 9 sends in 8 hours');
  if (ctx.slotsPerWindow_(5, windowMinutes) !== 97) throw new Error('5-minute spacing should fit 97 sends in 8 hours');
  if (ctx.slotsPerWindow_(1000, windowMinutes) !== 1) throw new Error('an interval longer than the window must still allow one send, not zero');
});

check('agent poll interval is one Apps Script actually accepts', () => {
  const src = readFileSync('shared/Config.gs', 'utf8');
  const m = src.match(/AGENT_POLL_MINUTES\s*=\s*(\d+)/);
  if (!m) throw new Error('AGENT_POLL_MINUTES not found');
  if ([1, 5, 10, 15, 30].indexOf(Number(m[1])) === -1)
    throw new Error('everyMinutes() only accepts 1, 5, 10, 15, 30 — got ' + m[1]);
});

check('the trigger is rebuilt when the poll interval changes', () => {
  const src = readFileSync('agent/Onboard.gs', 'utf8');
  const fn = src.match(/function ensureAgentTrigger_[\s\S]*?\n\}/);
  if (!fn) throw new Error('ensureAgentTrigger_ not found');
  if (!/TRIGGER_MINUTES/.test(fn[0]))
    throw new Error('interval is not recorded — changing AGENT_POLL_MINUTES would silently no-op on onboarded agents');
  if (!/deleteTrigger/.test(fn[0])) throw new Error('stale trigger is never removed');
});

check('remainingCapToday_ never goes negative and stops at the cap', () => {
  const ctx = loadSharedSchedule_();
  if (ctx.remainingCapToday_(20, 5) !== 15) throw new Error('20 cap, 5 sent should leave 15');
  if (ctx.remainingCapToday_(20, 25) !== 0) throw new Error('over-cap sent count must floor at 0, not go negative');
});

check('backoffMinutes_ grows and is capped', () => {
  const ctx = loadSharedSchedule_();
  if (ctx.backoffMinutes_(1) >= ctx.backoffMinutes_(2)) throw new Error('backoff should increase with attempts');
  if (ctx.backoffMinutes_(20) > 240) throw new Error('backoff must be capped at 240 minutes');
});

/** Loads shared/Mime.gs into a VM sandbox with Node-side base64/uuid stubs. */
function loadSharedMime_() {
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(readFileSync('shared/Mime.gs', 'utf8'), ctx);
  return ctx;
}

check('every send path produces multipart/alternative (text + html)', () => {
  const ctx = loadSharedMime_();
  const base64Fn = (s) => Buffer.from(s, 'utf8').toString('base64');
  const uuidFn = () => '12345678-1234-1234-1234-123456789012';
  const raw = ctx.buildMimeMessage_({
    fromDisplayName: 'Jane Exec', fromEmail: 'jane@moveinsync.com', toEmail: 'prospect@acme.com',
    replyTo: 'jane+o@moveinsync.com', subject: 'Quick question', html: '<p>Hi there</p>', text: 'Hi there',
  }, base64Fn, uuidFn);
  if (!ctx.mimeHasBothParts_(raw)) throw new Error('MIME message is missing multipart/alternative text+html parts');
});

check('agent send window guard: agent/Sender.gs calls isWithinSendWindow_ before every send', () => {
  const src = readFileSync('agent/Sender.gs', 'utf8');
  if (!/isWithinSendWindow_\(/.test(src)) throw new Error('processJob_ does not re-check the send window independently');
});

check('daily cap enforced server-side at poll time: pollDueJobs uses remainingCapToday_', () => {
  const src = readFileSync('gateway/AgentApi.gs', 'utf8');
  if (!/remainingCapToday_\(/.test(src) || !/capForSenderToday_\(/.test(src))
    throw new Error('pollDueJobs does not derive an allowance from the cap ramp');
});

check('suppressed email cannot be queued or sent, checked twice (import time + poll time)', () => {
  const importSrc = readFileSync('admin/Recipients.gs', 'utf8');
  const pollSrc = readFileSync('gateway/AgentApi.gs', 'utf8');
  if (!/suppressionSet_\(|isSuppressed_\(/.test(importSrc)) throw new Error('importRecipientsCsv does not check suppression at import time');
  if (!/isSuppressed_\(/.test(pollSrc)) throw new Error('pollDueJobs does not re-check suppression at send time');
});

check('idempotency key prevents double-send: reportSent short-circuits on an already-sent queue row', () => {
  const src = readFileSync('gateway/AgentApi.gs', 'utf8');
  if (!/status\s*===\s*['"]sent['"]\s*\)\s*return/.test(src))
    throw new Error('reportSent has no guard against re-processing an already-sent row');
});

// --- Stage 5: Signals (Tier B) ---

/**
 * The real agent code against a pretend Gmail that enforces Google's own rules:
 * labels cannot be created without gmail.labels, and a property over 9KB is refused.
 */
function gmailWorld_({ scopes = ['gmail.settings.basic', 'gmail.metadata', 'gmail.labels'], apiOn = true } = {}) {
  const app = createFakeApps({ project: 'agent', user: 'asha@moveinsync.com' });
  const g = { app, scopes, apiOn, labels: [{ id: 'INBOX', name: 'INBOX' }], filters: [], messages: {}, reported: [], labelCreates: 0, scanFails: false };
  const reply = (code, body) => ({ getResponseCode: () => code, getContentText: () => JSON.stringify(body) });
  const denied = () => reply(403, { error: { message: 'Request had insufficient authentication scopes.' } });
  app.sandbox.ScriptApp.getOAuthToken = () => 'test-token';
  app.sandbox.Session.getEffectiveUser = app.sandbox.Session.getActiveUser;
  app.sandbox.UrlFetchApp.fetch = (url, o = {}) => {
    if (!url.startsWith('https://gmail.googleapis.com/')) {
      const call = JSON.parse(o.payload);
      if (call.action === 'reportSignals') g.reported.push(...call.args[2]);
      return reply(200, { ok: true, result: {} });
    }
    if (!g.apiOn) return reply(403, { error: { message: 'Gmail API has not been used in project 1 before or it is disabled.' } });
    const path = url.split('/users/me')[1];
    const post = String(o.method).toLowerCase() === 'post';
    if (path === '/labels' && !post) return reply(200, { labels: g.labels });
    if (path === '/labels') {
      g.labelCreates++;
      if (!g.scopes.includes('gmail.labels')) return denied();
      const label = { id: 'L' + g.labels.length, name: JSON.parse(o.payload).name };
      g.labels.push(label);
      return reply(200, label);
    }
    if (path === '/settings/filters' && !post) return reply(200, { filter: g.filters });
    if (path === '/settings/filters') { g.filters.push(JSON.parse(o.payload)); return reply(200, {}); }
    if (path.startsWith('/messages?')) {
      if (g.scanFails) return reply(500, { error: { message: 'Backend Error' } });
      const label = g.labels.find((l) => l.id === path.match(/labelIds=([^&]+)/)[1]);
      return reply(200, { messages: ((label && g.messages[label.name]) || []).slice(0, 25).map((m) => ({ id: m.id })) });
    }
    const id = path.match(/^\/messages\/([^?]+)\?format=metadata/)[1];
    return reply(200, { payload: { headers: Object.values(g.messages).flat().find((m) => m.id === id).headers } });
  };
  const props = app.sandbox.PropertiesService.getUserProperties();
  app.sandbox.PropertiesService.getUserProperties = () => ({ ...props, setProperty(k, v) {
    if (String(v).length > 9000) throw new Error('Argument too large: value');
    props.setProperty(k, v);
  } });
  g.prop = (k, v) => (v === undefined ? props.getProperty(k) : props.setProperty(k, v));
  g.fresh = () => app.eval('TRANSPORT_PROBE_CACHE_ = null');   // each real run starts with an empty cache
  g.tick = () => { g.fresh(); app.call('runSignals_'); g.fresh(); };
  g.signals = () => { g.fresh(); return app.call('currentCapabilities_').signals; };
  return g;
}

check('reply and bounce tracking sets itself up for a sender who approved before the Gmail API was on, and only then reports itself as working', () => {
  const g = gmailWorld_();
  if (g.signals() !== false) throw new Error('claimed to see bounces with no labels or filters — the console would show a false 0%');
  g.tick();
  const names = g.labels.map((l) => l.name);
  ['Outreach/Replies', 'Outreach/Bounces', 'Outreach/Unsubscribes'].forEach((n) => { if (!names.includes(n)) throw new Error('label not created: ' + n); });
  if (g.filters.length !== 3) throw new Error('expected 3 filters, got ' + g.filters.length);
  if (g.signals() !== true) throw new Error('set up and checked, but not reported as working: ' + g.app.call('signalsStatus_').why);
  g.tick(); g.tick();
  if (g.filters.length !== 3 || g.labelCreates !== 3) throw new Error('setup was repeated: ' + g.filters.length + ' filters, ' + g.labelCreates + ' label calls');
  const tick = stripComments_(readFileSync('agent/Sender.gs', 'utf8')).match(/function tick\(\)[\s\S]*?\n\}/)[0];
  if (!/runSignals_\(\)/.test(tick)) throw new Error('the automatic check never runs the setup and scan');
});

check('reply and bounce tracking is never claimed when any part of it is broken', () => {
  const working = () => { const g = gmailWorld_(); g.tick(); if (!g.signals()) throw new Error('the starting point should be working'); return g; };
  const breaks = {
    'the API is off': (g) => { g.apiOn = false; },
    'a label was deleted': (g) => { g.labels = g.labels.filter((l) => l.name !== 'Outreach/Bounces'); },
    'a filter was deleted': (g) => { g.filters = g.filters.filter((f) => !f.criteria.from); },
    'a filter applies another label': (g) => { g.filters.find((f) => f.criteria.from).action.addLabelIds = ['INBOX']; },
    'a filter was narrowed': (g) => { g.filters.find((f) => f.criteria.from).criteria.subject = 'x'; },
    'the inbox has not been checked for 2 hours': (g) => { g.prop('SIGNAL_SCAN_OK_AT', String(Date.now() - 2 * 3600000)); },
  };
  for (const [what, breakIt] of Object.entries(breaks)) {
    const g = working();
    breakIt(g);
    if (g.signals() !== false) throw new Error('still claims to see bounces when ' + what);
  }
  // scans that keep failing do not count as a check of the inbox
  const g = working();
  g.prop('SIGNAL_SCAN_OK_AT', String(Date.now() - 2 * 3600000));
  g.scanFails = true;
  g.tick();
  if (g.signals() !== false) throw new Error('a failed scan was counted as a working one');
});

check('without the label permission, setup fails visibly, is retried hourly rather than every tick, and recovers once granted', () => {
  const g = gmailWorld_({ scopes: ['gmail.settings.basic', 'gmail.metadata'] });
  g.tick(); g.tick(); g.tick();
  if (g.labelCreates !== 1) throw new Error('expected one attempt, got ' + g.labelCreates);
  if (g.signals() !== false) throw new Error('claims to see bounces without the permission to set it up');
  g.fresh();
  if (!/insufficient authentication scopes/.test(g.app.call('signalsStatus_').why)) throw new Error('the reason is not shown: ' + g.app.call('signalsStatus_').why);
  g.scopes.push('gmail.labels');
  g.prop('SIGNAL_SETUP_TRIED_AT', String(Date.now() - 2 * 3600000));
  g.tick();
  if (g.signals() !== true) throw new Error('did not recover after the permission was granted: ' + g.app.call('signalsStatus_').why);
});

check('each reply and bounce is reported once, however many there are and however the header is spelled', () => {
  const g = gmailWorld_();
  g.tick();
  const hex = (n) => (0x1900000000000000n + BigInt(n)).toString(16);
  const all = Array.from({ length: 1200 }, (_, i) => ({ id: hex(i), headers: [{ name: 'From', value: 'Mail Delivery <x@example.com>' }, { name: 'In-reply-to', value: `<m${i}>` }] }));
  // newest first, as Gmail lists them, arriving 25 at a time
  for (let n = 25; n <= all.length; n += 25) { g.messages['Outreach/Bounces'] = all.slice(0, n).reverse(); g.tick(); }
  g.tick(); g.tick();
  const ids = g.reported.map((s) => s.gmail_message_id);
  if (ids.length !== 1200 || new Set(ids).size !== 1200) throw new Error(`${ids.length} reports for 1200 bounces (${new Set(ids).size} different) — repeats would trip the 3% halt`);
  if (g.reported.some((s) => s.kind !== 'bounce' || !s.in_reply_to)) throw new Error('a bounce lost the id that matches it to a person');
  g.messages.sent = [{ id: 'sent1', headers: [{ name: 'Message-Id', value: '<abc@mail.gmail.com>' }] }];
  if (g.app.call('getRfcMessageId_', 'sent1') !== '<abc@mail.gmail.com>') throw new Error('a sent email\'s Message-Id was missed, so its bounce could never be matched');
});

check('a campaign is released on "no bounces" only if a bounce to its first emails could have been seen', () => {
  const w = autoWorld_();
  const id = w.start().id || w.camp().id;
  const recipients = w.app.rows('Recipients').slice(0, 5);
  w.app.insert('Queue', recipients.map((r, i) => ({ id: `first${i}`, campaign_id: id, recipient_id: r.id, sender_email: w.senders[0],
    due_at_utc: new Date(), status: 'sent', sent_at: new Date(), sent_message_id: `<f${i}@mail.gmail.com>` })));
  const health = () => w.app.call('canaryHealth_', w.camp());
  const signals = (on) => w.app.call('updateRow_', 'Senders', w.senders[0], { capabilities: { signals: on } });
  signals(false);
  if (health().ok || !health().human) throw new Error('released without being able to see bounces: ' + JSON.stringify(health()));
  signals(true);
  if (!health().ok) throw new Error('a healthy, visible first batch was held: ' + JSON.stringify(health()));
  w.app.call('updateRow_', 'Queue', 'first2', { sent_message_id: '' });
  if (health().ok || !health().human) throw new Error('released although one first email could not be traced: ' + JSON.stringify(health()));
  w.app.call('updateRow_', 'Queue', 'first2', { sent_message_id: '<f2@mail.gmail.com>' });
  w.app.call('updateRow_', 'Recipients', recipients[0].id, { status: 'bounced' });
  if (health().ok) throw new Error('released although a first email bounced');
});

check('an invite link that was already decided never asks the same question again', () => {
  const gs = readFileSync('agent/Approve.gs', 'utf8');
  const fn = gs.match(/function approvalViewFor_[\s\S]*?\n\}/);
  if (!fn) throw new Error('approvalViewFor_ not found');
  const ctx = vm.createContext({});
  vm.runInContext(fn[0] + '\n__f = approvalViewFor_;', ctx);
  const view = (status, self) => ctx.__f(status, self);
  if (view('pending').view !== 'ask') throw new Error('a request nobody has answered must still ask');
  const live = view('approved', { canSend: true, expiresAt: '2027-01-20', daysLeft: 12 });
  if (live.view !== 'approved' || live.daysLeft !== 12) throw new Error('an approved, live grant must say it is already approved, with the days left');
  if (view('approved', { canSend: false, expiresAt: '2026-12-01' }).view !== 'closed') throw new Error('a lapsed grant must say it has ended, not ask again');
  if (view('approved', null).view !== 'closed') throw new Error('an approved request whose sender state cannot be read must not re-ask');
  if (view('denied').view !== 'closed' || view('revoked').view !== 'closed') throw new Error('a declined or stopped request must not re-ask');
  if (/approve again, ask for a fresh link/.test(view('denied').text)) throw new Error('declining is final; it should not suggest re-approving in the same breath');
  // the page must actually branch on it, and the server must send it
  const html = readFileSync('agent/ui/Approve.html', 'utf8');
  if (!/d\.page && d\.page\.view !== 'ask'/.test(html)) throw new Error('Approve.html does not branch on the decided view — it would ask again');
  if (!/page: approvalViewFor_\(/.test(gs)) throw new Error('getDelegationForApproval does not return the view');
});
check('every permission the sender app asks Google for is explained in plain words, on the invite AND on the approval page', () => {
  // The page once said "cannot read your inbox" while Google's screen also listed message headers, labels, filters and
  // background running. Words and permissions now live side by side: adding a scope without words for it fails here.
  const scopes = JSON.parse(readFileSync('agent/appsscript.json', 'utf8')).oauthScopes.map((s) => s.replace('https://www.googleapis.com/auth/', ''));
  const words = {
    'gmail.send': /send email as you/, 'script.send_mail': /send email as you/,
    'gmail.settings.basic': /add labels and filters/, 'gmail.labels': /add labels and filters/,
    'gmail.metadata': /see who an email is from and its subject/,
    'userinfo.email': /see your email address/,
    'script.scriptapp': /run by itself in the background, and talk to our outreach system/, 'script.external_request': /run by itself in the background, and talk to our outreach system/,
  };
  const page = readFileSync('agent/ui/Approve.html', 'utf8');
  const app = createFakeApps(); app.bootstrap();
  const invite = app.call('delegationInviteText', app.call('requestDelegation', 'asha@moveinsync.com', 14, 'Demo').id);
  scopes.forEach((s) => {
    if (!words[s]) throw new Error('"' + s + '" is requested but nothing explains it to the person approving — add words for it here, on the invite and on the page');
    if (!words[s].test(invite)) throw new Error('the invite does not explain ' + s);
    if (!words[s].test(page)) throw new Error('the approval page does not explain ' + s);
  });
  if (/cannot read your inbox/i.test(page)) throw new Error('the approval page again says "cannot read your inbox", which Google\'s own screen contradicts');
  if (!/can't open or read what your emails say/.test(page) || !/can't open or read what your emails say/.test(invite)) throw new Error('the page and invite must both say what the tool still cannot do');
});
check('outside test access is closed: no account outside the company domain can take part, and a leftover row for one cannot send', () => {
  // To reopen it on purpose for a test, change these three together and revert after (see shared/Config.gs): the list, the
  // manifest access, and this check.
  const cfg = vm.createContext({});
  vm.runInContext(readFileSync('shared/Config.gs', 'utf8') + '\n__cfg = { external: EXTERNAL_TEST_DELEGATORS, seeds: SEED_MAILBOXES };', cfg);
  if (cfg.__cfg.external.length) throw new Error('EXTERNAL_TEST_DELEGATORS is not empty — an account outside the domain can approve sending: ' + cfg.__cfg.external.join(', '));
  const outside = cfg.__cfg.seeds.filter((a) => !/@moveinsync\.com$/.test(a));
  if (outside.length) throw new Error('a seed mailbox is outside the company domain: ' + outside.join(', '));
  const manifest = JSON.parse(readFileSync('agent/appsscript.json', 'utf8'));
  if (manifest.webapp.access !== 'DOMAIN') throw new Error('the sender app is open to ' + manifest.webapp.access + ', not just the company domain');
  const gw = createFakeApps({ project: 'gateway' }); gw.bootstrap();
  const hash = gw.call('sha256Hex_', 'k');
  const row = (email) => ({ email, display_name: 'x', status: 'active', secret_hash: hash, timezone: 'Asia/Kolkata', ramp_start_date: new Date(Date.now() - 30 * 864e5), last_heartbeat: new Date(), sends_expire_at: '' });
  gw.insert('Senders', [row('vyom2724@gmail.com'), row('a@moveinsync.com')]);
  gw.insert('Campaigns', [{ id: 'c1', name: 'T', status: 'running', subject: 's', preheader: 'p', body_source: 'b {{unsubscribe}}', sender_pool: 'vyom2724@gmail.com', tz_mode: 'sender' }]);
  gw.insert('Recipients', [{ id: 'c1-r1', campaign_id: 'c1', email: 'p@example.com', status: 'scheduled', custom: {} }]);
  gw.insert('Queue', [{ id: 'q1', campaign_id: 'c1', recipient_id: 'c1-r1', sender_email: 'vyom2724@gmail.com', due_at_utc: new Date(Date.now() - 60000), status: 'pending', attempts: 0 }]);
  if (gw.call('pollDueJobs', 'vyom2724@gmail.com', 'k').length !== 0) throw new Error('a leftover outside account was handed work');
  if (gw.call('heartbeat', 'vyom2724@gmail.com', 'k', 'v', {}).status === 'active') throw new Error('a leftover outside account is told it is active');
  if (gw.call('senderState_', gw.rows('Senders')[0]).canSend) throw new Error('senderState_ says a leftover outside account can send');
  if (!gw.call('senderState_', gw.rows('Senders')[1]).canSend) throw new Error('a company account can no longer send');
});
check('a line break in a merge value or name can never start a new mail header (no Bcc through a CSV cell)', () => {
  const ctx = vm.createContext({ Buffer });
  vm.runInContext(readFileSync('shared/Mime.gs', 'utf8'), ctx);
  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
  const headerNames = (raw) => raw.split('\r\n\r\n')[0].split('\r\n').map((l) => l.split(':')[0]);
  const build = (o) => ctx.buildMimeMessage_({ fromDisplayName: 'Asha', fromEmail: 'asha@moveinsync.com', toEmail: 'ann@example.com', replyTo: 'r@moveinsync.com',
    subject: 'Hello', html: '<p>hi</p>', text: 'hi', ...o }, b64, () => 'u-u');
  const expected = ['From', 'To', 'Reply-To', 'Subject', 'MIME-Version', 'Content-Type'].join();
  [{ subject: 'Note for Acme\r\nBcc: victim@evil.example' }, { subject: 'Note\nBcc: victim@evil.example' },
    { fromDisplayName: 'Asha\r\nBcc: victim@evil.example' }, { replyTo: 'r@x.com\r\nBcc: victim@evil.example' },
    { toEmail: 'ann@example.com\r\nBcc: victim@evil.example' }, { subject: 'a\u2028Bcc: victim@evil.example' },
  ].forEach((o) => {
    const raw = build(o);
    if (headerNames(raw).join() !== expected) throw new Error('an injected header got through for ' + JSON.stringify(o) + ': ' + headerNames(raw).join());
  });
  if (!/^Subject: Hello$/m.test(build({}))) throw new Error('an ordinary subject changed');
  if (!/^Subject: Note for Acme Bcc: victim/m.test(build({ subject: 'Note for Acme\r\nBcc: victim@evil.example' }))) throw new Error('the text was dropped instead of flattened');
});
check('the invite tells a new sender what Google will ask for, before Google asks', () => {
  const app = createFakeApps();
  app.bootstrap();
  const made = app.call('requestDelegation', 'asha@moveinsync.com', 14, 'Demo');
  const text = app.call('delegationInviteText', made.id);
  [/send email as you/, /labels and filters/, /replied or an email bounced/, /can't open or read/, /Select all/].forEach((re) => {
    if (!re.test(text)) throw new Error('the invite no longer explains: ' + re);
  });
  if (!text.includes(made.approvalUrl)) throw new Error('the approval link is missing');
});

/** Loads agent/Signals.gs for its pure helpers. */
function loadAgentSignals_() {
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(readFileSync('agent/Signals.gs', 'utf8'), ctx);
  return ctx;
}

check('parseFromAddress_ extracts the bare email from a display-name From header', () => {
  const ctx = loadAgentSignals_();
  if (ctx.parseFromAddress_('Jane Prospect <jane@acme.com>') !== 'jane@acme.com')
    throw new Error('failed on display-name form');
  if (ctx.parseFromAddress_('jane@acme.com') !== 'jane@acme.com')
    throw new Error('failed on bare-address form');
  if (ctx.parseFromAddress_('Jane <JANE@ACME.COM>') !== 'jane@acme.com')
    throw new Error('should lowercase the extracted address');
});

check('reply signal handling: reportSignals updates status and cancels remaining sends for that recipient', () => {
  const src = readFileSync('gateway/AgentApi.gs', 'utf8');
  if (!/sig\.kind === 'reply'/.test(src) || !/cancelPendingQueueForRecipient_\(/.test(src))
    throw new Error("reportSignals doesn't auto-pause on reply");
  if (!/findRecipientByRfcMessageId_\(/.test(src))
    throw new Error('reply matching does not go through Message-ID / In-Reply-To');
});

/** A gateway with two active senders; sender a has 12 emails sent in the last hour, each traceable by Message-Id. */
function bounceWorld_() {
  const gw = createFakeApps({ project: 'gateway' }); gw.bootstrap();
  const SECRET = 'k';
  const now = new Date();
  const sender = (email) => ({ email, display_name: email.split('@')[0], status: 'active', secret_hash: gw.call('sha256Hex_', SECRET), timezone: 'Asia/Kolkata',
    ramp_start_date: new Date(now - 30 * 864e5), last_heartbeat: now, sends_expire_at: '' });
  gw.insert('Senders', [sender('a@moveinsync.com'), sender('b@moveinsync.com')]);
  gw.insert('Campaigns', [{ id: 'c1', name: 'T', status: 'running', subject: 's', preheader: 'p', body_source: 'b {{unsubscribe}}', sender_pool: 'a@moveinsync.com,b@moveinsync.com', tz_mode: 'sender' }]);
  const recips = [], queue = [];
  for (let i = 0; i < 12; i++) {
    recips.push({ id: 'c1-r' + i, campaign_id: 'c1', email: 'p' + i + '@example.com', status: 'sent', custom: {} });
    queue.push({ id: 'c1-r' + i + '-q', campaign_id: 'c1', recipient_id: 'c1-r' + i, sender_email: 'a@moveinsync.com', due_at_utc: now, status: 'sent',
      sent_at: new Date(now - 3600e3), sent_message_id: '<m' + i + '@x>' });
  }
  gw.insert('Recipients', recips); gw.insert('Queue', queue);
  const signal = (kind, i) => gw.call('reportSignals', 'a@moveinsync.com', SECRET, [{ kind, gmail_message_id: kind + i, in_reply_to: '<m' + i + '@x>', from_header: 'someone@example.com' }]);
  const status = (e) => gw.rows('Senders').find((s) => s.email === e).status;
  return { gw, SECRET, now, signal, status };
}
check('replies: matched by In-Reply-To, else by who it is from; a reply to the test copy or with no header still counts', () => {
  const w = bounceWorld_();
  const { gw, SECRET } = w;
  const status = (id) => gw.rows('Recipients').find((r) => r.id === id).status;
  const reply = (sender, inReplyTo, from, id) => gw.call('reportSignals', sender, SECRET, [{ kind: 'reply', gmail_message_id: id, in_reply_to: inReplyTo, from_header: from }]);
  reply('a@moveinsync.com', '<m0@x>', 'other-address@example.com', 'g0');
  if (status('c1-r0') !== 'replied') throw new Error('a reply with a matching In-Reply-To was not counted');
  // the test copy of the campaign went to p1 too, and p1 answered that one
  gw.insert('Queue', [{ id: 'c1-seed-0', campaign_id: 'c1', recipient_id: 'seed:p1@example.com', sender_email: 'a@moveinsync.com', status: 'sent', sent_at: w.now, sent_message_id: '<seed@x>' }]);
  reply('a@moveinsync.com', '<seed@x>', 'p1@example.com', 'g1');
  if (status('c1-r1') !== 'replied') throw new Error('a reply to the test copy from a real recipient was not counted');
  reply('a@moveinsync.com', '', 'P2@Example.com', 'g2');
  if (status('c1-r2') !== 'replied') throw new Error('a reply with no In-Reply-To was not matched by its From address');
  if (gw.rows('Signals').filter((s) => s.kind === 'reply' && s.matched_recipient_id).length !== 3) throw new Error('the matched person is not recorded on the signal');
  // never by guesswork: not a stranger, and not a person only another sender emailed
  reply('a@moveinsync.com', '', 'stranger@example.com', 'g3');
  reply('b@moveinsync.com', '', 'p3@example.com', 'g4');
  if (status('c1-r3') !== 'sent') throw new Error('a reply in one sender\'s inbox was counted against an email another sender sent');
  if (gw.rows('Recipients').filter((r) => r.status === 'replied').length !== 3) throw new Error('an unmatched reply changed somebody');
  // a bounce is never matched by its From address (that is the mail system, not a person)
  gw.call('reportSignals', 'a@moveinsync.com', SECRET, [{ kind: 'bounce', gmail_message_id: 'g5', in_reply_to: '', from_header: 'p4@example.com' }]);
  if (status('c1-r4') !== 'sent') throw new Error('a bounce was matched by its From address');
});
check('bounces: one stray bounce changes nothing; repeated bounces pause THAT sender only, and everyone else keeps sending', () => {
  const w = bounceWorld_();
  w.signal('bounce', 0);
  if (w.status('a@moveinsync.com') !== 'active') throw new Error('a single bounce paused the sender');
  w.signal('bounce', 1);
  if (w.status('a@moveinsync.com') !== 'paused') throw new Error('2 bounces in 12 sends did not pause the sender');
  if (w.status('b@moveinsync.com') !== 'active') throw new Error('another sender was stopped by a bounce that was not theirs');
  if (w.gw.call('isKillSwitchOn_')) throw new Error('a bounce switched everything off');
  const why = w.gw.rows('Control').find((c) => c.key === 'sender_paused:a@moveinsync.com');
  if (!why || !/2 of the last 12 emails bounced/.test(why.value)) throw new Error('the reason is not recorded: ' + JSON.stringify(why));
  if (w.gw.call('pollDueJobs', 'a@moveinsync.com', w.SECRET).length !== 0) throw new Error('a paused sender was handed work');
});
check('bounces: notices about mail the tool did not send never count, and two notices for one email count once', () => {
  const w = bounceWorld_();
  // two notices about one email the sender wrote by hand (its Message-Id is in no Queue row)
  w.gw.call('reportSignals', 'a@moveinsync.com', w.SECRET, [
    { kind: 'bounce', gmail_message_id: 'n1', in_reply_to: '<personal@x>', from_header: 'mailer-daemon@googlemail.com' },
    { kind: 'bounce', gmail_message_id: 'n2', in_reply_to: '<personal@x>', from_header: 'mailer-daemon@googlemail.com' },
  ]);
  if (w.status('a@moveinsync.com') !== 'active') throw new Error('bounces of mail the tool never sent paused the sender');
  if (w.gw.rows('Signals').filter((s) => s.kind === 'bounce').length !== 2) throw new Error('the notices were not kept as signals');
  // two notices for ONE campaign email
  w.gw.call('reportSignals', 'a@moveinsync.com', w.SECRET, [
    { kind: 'bounce', gmail_message_id: 'n3', in_reply_to: '<m0@x>', from_header: 'mailer-daemon@googlemail.com' },
    { kind: 'bounce', gmail_message_id: 'n4', in_reply_to: '<m0@x>', from_header: 'mailer-daemon@googlemail.com' },
  ]);
  if (w.status('a@moveinsync.com') !== 'active') throw new Error('one bounced email was counted twice and paused the sender');
  if (w.gw.call('recentBounceStats_', 'a@moveinsync.com', new Date()).bounced !== 1) throw new Error('one bounced email did not count as one');
  // a second, different campaign email bouncing is a real second bounce
  w.signal('bounce', 1);
  if (w.status('a@moveinsync.com') !== 'paused') throw new Error('2 real bounces in 12 sends did not pause the sender');
});
check('bounces count by the days since the send, not "today": a bounce that comes back the next morning still counts', () => {
  const w = bounceWorld_();
  const yesterday = new Date(Date.now() - 20 * 3600e3);
  w.gw.insert('Signals', [{ ts: yesterday, sender_email: 'a@moveinsync.com', kind: 'bounce', gmail_message_id: 'old', in_reply_to: '<m9@x>', from_header: 'x', matched_recipient_id: 'c1-r9' }]);
  w.signal('bounce', 0);
  if (w.status('a@moveinsync.com') !== 'paused') throw new Error('last night\'s bounce was not counted with this morning\'s');
});
check('bounces: a bounced address is on the never-email list, and a person must resume a paused sender (counting starts again)', () => {
  const w = bounceWorld_();
  w.signal('bounce', 3);
  const row = w.gw.rows('Suppression').find((s) => s.email === 'p3@example.com');
  if (!row || row.reason !== 'bounce') throw new Error('a bounced address was not suppressed: ' + JSON.stringify(w.gw.rows('Suppression')));
  if (w.gw.rows('Recipients').find((r) => r.id === 'c1-r3').status !== 'bounced') throw new Error('the person was not marked bounced');
  w.signal('bounce', 4);
  if (w.status('a@moveinsync.com') !== 'paused') throw new Error('not paused');
  const spin = Date.now() + 5; while (Date.now() < spin) { /* make "after the resume" strictly later */ }
  if (!w.gw.call('resumeSender_', 'a@moveinsync.com', 'admin@moveinsync.com')) throw new Error('could not resume');
  if (w.status('a@moveinsync.com') !== 'active') throw new Error('resume did not reactivate the sender');
  if (w.gw.call('resumeSender_', 'a@moveinsync.com', 'admin@moveinsync.com')) throw new Error('resuming a sender that is not paused should do nothing');
  w.signal('bounce', 5); w.signal('bounce', 6);
  if (w.status('a@moveinsync.com') !== 'active') throw new Error('bounces from before the resume, or too few new sends, paused it again');
  w.gw.insert('Queue', Array.from({ length: 10 }, (_, i) => ({ id: 'n' + i, campaign_id: 'c1', recipient_id: 'c1-r' + i, sender_email: 'a@moveinsync.com', due_at_utc: new Date(),
    status: 'sent', sent_at: new Date(Date.now() + 1000), sent_message_id: '<n' + i + '@x>' })));
  w.signal('bounce', 7);
  if (w.status('a@moveinsync.com') !== 'paused') throw new Error('it was not paused again after enough new bounces');
});
check('a reply or bounce writes the suppression FIRST, so a failure part-way still leaves the person protected', () => {
  const w = bounceWorld_();
  w.gw.eval("var __realUpdateRow = updateRow_; updateRow_ = function (tab, key, patch) { if (tab === 'Recipients') throw new Error('sheet write failed'); return __realUpdateRow(tab, key, patch); };");
  ['reply', 'bounce'].forEach((kind, n) => {
    try { w.signal(kind, 5 + n); } catch (e) { /* the failure is the point */ }
    if (!w.gw.rows('Suppression').some((s) => s.email === 'p' + (5 + n) + '@example.com')) throw new Error('a failed write after a ' + kind + ' left the person mailable');
  });
});
check('a reply holds that person out of every later campaign (the agent cannot read a reply, so it cannot tell "stop" from "interested")', () => {
  const w = bounceWorld_();
  w.gw.insert('Queue', [{ id: 'later', campaign_id: 'c1', recipient_id: 'c1-r5', sender_email: 'a@moveinsync.com', due_at_utc: new Date(), status: 'pending', attempts: 0 }]);
  w.signal('reply', 5);
  const row = w.gw.rows('Suppression').find((s) => s.email === 'p5@example.com');
  if (!row || row.reason !== 'replied') throw new Error('a replier was not held back: ' + JSON.stringify(w.gw.rows('Suppression')));
  if (w.gw.rows('Queue').find((q) => q.id === 'later').status !== 'cancelled') throw new Error('mail still queued to a replier was not cancelled');
  if (w.status('a@moveinsync.com') !== 'active') throw new Error('a reply paused the sender');
});
check('unsubscribe signal handling: reportSignals adds a permanent suppression and cancels pending sends globally', () => {
  const src = readFileSync('gateway/AgentApi.gs', 'utf8');
  if (!/addSuppression_\(/.test(src) || !/cancelPendingQueueForEmail_\(/.test(src))
    throw new Error("reportSignals doesn't suppress + cancel on unsubscribe");
});

check('Signals scanning never requests a body/snippet field from the Gmail API', () => {
  const src = stripComments_(readFileSync('agent/Signals.gs', 'utf8'));
  if (/snippet|format=full|format=raw/.test(src))
    throw new Error('agent/Signals.gs requests more than metadata — Tier B violation');
  if (!/format=metadata/.test(src)) throw new Error('expected an explicit format=metadata request');
});

check('every admin UI partial\'s script parses (a syntax error in one view blanks that whole screen)', () => {
  const bad = [];
  readdirSync('admin/ui').filter((f) => f.endsWith('.html')).forEach((f) => {
    const html = readFileSync(`admin/ui/${f}`, 'utf8').replace(/<\?[\s\S]*?\?>/g, '');
    (html.match(/<script>[\s\S]*?<\/script>/g) || []).forEach((block) => {
      try { new Function(block.replace(/^<script>|<\/script>$/g, '')); } catch (e) { bad.push(f + ': ' + e.message); }
    });
  });
  if (bad.length) throw new Error(bad.join('; '));
});

check('sample states have exactly the shape the live Home model has, so they cannot drift from the real screen', () => {
  const w = issueWorld_();
  const { app, now } = w;
  app.insert('Senders', [w.sender('asha@moveinsync.com', { last_heartbeat: w.hoursAgo(3) })]);
  app.insert('Campaigns', [w.camp('c1')]);
  app.insert('Queue', w.queued('c1', 'asha@moveinsync.com', 5, w.hoursAgo(1)));
  app.call('runIssueCheck_', now);
  const real = app.call('buildHomeModel_', now);
  if (!real.issues.length || !real.campaigns.length) throw new Error('the reference model needs an issue and a campaign to compare against');
  const win = { SAMPLE: {} };
  vm.runInContext(readFileSync('admin/ui/Samples.html', 'utf8').replace(/<\/?script>/g, ''), vm.createContext({ window: win }));
  const keys = (o) => Object.keys(o).sort().join();
  const problems = [];
  win.SAMPLE_STATES.forEach(([key]) => {
    const s = win.sampleModel(key);
    const cmp = (label, a, b) => { if (keys(a) !== keys(b)) problems.push(`${key}.${label}: ${keys(a)} != ${keys(b)}`); };
    cmp('model', s, real); cmp('verdict', s.verdict, real.verdict); cmp('capabilities', s.capabilities, real.capabilities); cmp('senders', s.senders, real.senders);
    s.issues.forEach((i) => cmp('issue', i, real.issues[0]));
    s.campaigns.forEach((c) => { cmp('campaign', c, real.campaigns[0]); cmp('metrics', c.metrics, real.campaigns[0].metrics); });
  });
  if (problems.length) throw new Error(problems.join('\n'));
});


// ───────────────────────────── self-serve roles ─────────────────────────────

function expectErr_(fn, re, what) {
  try { fn(); } catch (e) { if (re.test(String(e.message))) return; throw new Error((what || 'call') + ' failed with the wrong error: ' + e.message); }
  throw new Error((what || 'call') + ' should have been refused');
}
const ADMIN_USER = 'vyom.chopra@moveinsync.com';
function memberWorld_() {
  const w = autoWorld_({ senders: [ADMIN_USER, 'asha@moveinsync.com'], people: 12 });
  const as = (email) => { w.app.state.user = email; };
  as(ADMIN_USER);
  w.app.call('grantAccess', 'mimi@moveinsync.com', 30, 'test', 'member');
  w.app.call('grantAccess', 'swati@moveinsync.com', 30, 'test', 'member');
  const csv = (tag) => 'Email,First Name\n' + Array.from({ length: 6 }, (_, i) => `${tag}${i}@example.com,P${i}`).join('\n');
  const start = (list, extra = {}) => w.app.call('startAutoCampaign', { name: 'Mimi campaign', subject: 'Quick note, {{firstName}}', preheader: 'A short thought',
    bodySource: AUTO_BODY, senderPool: ['asha@moveinsync.com'], listId: list.id, ...extra });
  return { ...w, as, csv, start, adminStart: w.start };
}

check('content rules: an admin can waive the opt-out line and the link limit for one campaign, a member never can, and nothing else can be waived', () => {
  const w = memberWorld_();
  const { app, as } = w;
  const both = ['unsubscribe_present', 'link_limit'];
  const bad = '<p>Hi {{firstName}},</p><p><a href="https://a.example/x">one</a> and <a href="https://b.example/y">two</a></p>';
  const list = app.call('createListFromCsv', 'A', w.csv('a'), 'a.csv');
  const input = { name: 'Waived', subject: 'Quick note, {{firstName}}', preheader: 'A short thought', bodySource: bad, bodyMode: 'html',
    senderPool: ['asha@moveinsync.com'], listId: list.id };
  const line = (r, id) => r.checks.find((c) => c.id === id) || {};

  // by default both still block, for an admin too — who is offered the way through, on these two lines only
  let r = app.call('reviewDraft', input);
  both.forEach((id) => { if (line(r, id).level !== 'block' || !line(r, id).canOverride) throw new Error(id + ' should block an admin and offer the waiver: ' + JSON.stringify(line(r, id))); });
  if (r.ok) throw new Error('the draft passed without a waiver');
  if (r.checks.some((c) => c.canOverride && !both.includes(c.id))) throw new Error('a waiver was offered on another rule');
  let s = app.call('startAutoCampaign', input);
  if (s.started || s.problems.length !== 2) throw new Error('Send went through without a waiver: ' + JSON.stringify(s));

  // waived: said in words, no longer blocking, and Send goes through with the admin's name recorded
  r = app.call('reviewDraft', { ...input, preflightOverrides: both });
  both.forEach((id) => { if (line(r, id).level !== 'warn' || !line(r, id).overridden || !/allowed by an admin/.test(line(r, id).text)) throw new Error(id + ' waived: ' + JSON.stringify(line(r, id))); });
  if (!r.ok) throw new Error('still blocked after the waiver: ' + JSON.stringify(r.checks.filter((c) => c.level === 'block')));
  s = app.call('startAutoCampaign', { ...input, preflightOverrides: both });
  if (!s.started) throw new Error('a waived campaign did not start: ' + JSON.stringify(s));
  const row = app.rows('Campaigns').find((c) => c.id === s.campaignId);
  if (row.preflight_overrides !== both.join(',')) throw new Error('the waiver was not saved on the campaign: ' + row.preflight_overrides);
  if (!app.rows('Events').some((e) => e.campaign_id === s.campaignId && e.actor === ADMIN_USER && /preflight_override/.test(JSON.stringify(e.detail)))) throw new Error('the waiver was not logged');
  // the launch gate reads the same waiver
  if (!app.call('runPreflight_', row).ok) throw new Error('the saved waiver is not honoured at launch');

  // a waiver covers the named rule only; one that is not on the list is ignored
  r = app.call('reviewDraft', { ...input, bodySource: bad + '<img src="https://x/y.png">', preflightOverrides: both.concat('no_images_first_touch') });
  if (line(r, 'no_images_first_touch').level !== 'block' || r.ok) throw new Error('an image was waived');
  if (app.call('cleanPreflightOverrides_', 'link_limit, no_images_first_touch,link_limit,x').join() !== 'link_limit') throw new Error('the waiver list is not cleaned');

  // a member: no offer, and a waiver sent anyway is ignored at both the Checks step and Send
  as('mimi@moveinsync.com');
  const ml = app.call('createListFromCsv', 'M', w.csv('m'), 'm.csv');
  r = app.call('reviewDraft', { ...input, listId: ml.id, preflightOverrides: both });
  both.forEach((id) => { if (line(r, id).level !== 'block' || line(r, id).canOverride || line(r, id).overridden) throw new Error('a member got a waiver on ' + id); });
  s = w.start(ml, { bodySource: bad, bodyMode: 'html', preflightOverrides: both });
  if (s.started) throw new Error('a member\'s waiver let the campaign start');
  if (app.rows('Campaigns').find((c) => c.id === s.campaignId).preflight_overrides) throw new Error('a member\'s waiver was saved');
});

check('roles: who is an admin, a member, or nobody', () => {
  const { app, as } = memberWorld_();
  const past = new Date(Date.now() - 864e5);
  app.insert('AccessGrants', [
    { email: 'legacy@moveinsync.com', expires_at: new Date(Date.now() + 864e5 * 5), revoked: false },                       // written before roles existed
    { email: 'expired@moveinsync.com', expires_at: past, revoked: false, role: 'member' },
    { email: 'revoked@moveinsync.com', expires_at: new Date(Date.now() + 864e5 * 5), revoked: true, role: 'member' },
    { email: 'outsider@gmail.com', expires_at: new Date(Date.now() + 864e5 * 5), revoked: false, role: 'member' },
  ]);
  const role = (e) => app.call('roleOf_', e);
  const want = { [ADMIN_USER]: 'admin', 'legacy@moveinsync.com': 'admin', 'mimi@moveinsync.com': 'member', 'expired@moveinsync.com': '',
    'revoked@moveinsync.com': '', 'outsider@gmail.com': '', 'nobody@moveinsync.com': '', '': '' };
  Object.keys(want).forEach((e) => { if (role(e) !== want[e]) throw new Error(`${e || '(blank)'} should be "${want[e]}" but is "${role(e)}"`); });
  // an admin cannot be demoted by a grant row: the permanent list wins
  app.call('grantAccess', ADMIN_USER, 5, '', 'member');
  if (role(ADMIN_USER) !== 'admin') throw new Error('a grant row demoted someone on the permanent allowlist');
  as('mimi@moveinsync.com');
  expectErr_(() => app.call('grantAccess', 'swati@moveinsync.com', 5, '', 'admin'), /Not authorized/, 'a member granting someone admin');
});

check('roles: a stranger is refused by every public function, and a member by every function not on the pinned list', () => {
  const { app, as } = memberWorld_();
  const fns = publicAdminFunctions_().map((f) => f.name).filter((n) => !GUARD_EXEMPT.has(n));
  as('stranger@moveinsync.com');
  fns.forEach((n) => expectErr_(() => app.call(n), /Not authorized/, n + ' as a stranger'));
  as('outsider@gmail.com');
  fns.forEach((n) => expectErr_(() => app.call(n), /Not authorized/, n + ' as an outside address'));
  as('mimi@moveinsync.com');
  fns.filter((n) => !MEMBER_FUNCTIONS.includes(n)).forEach((n) => expectErr_(() => app.call(n), /Not authorized/, n + ' as a member'));
});

check('roles: a member sees and acts on only their own lists and campaigns; an admin sees all', () => {
  const w = memberWorld_();
  const { app, as } = w;
  w.adminStart(); // the admin's own campaign, which a member must never see
  as('mimi@moveinsync.com');
  const mine = app.call('createListFromCsv', 'Mimi list', w.csv('m'), 'm.csv');
  as('swati@moveinsync.com');
  const hers = app.call('createListFromCsv', 'Swati list', w.csv('s'), 's.csv');

  // lists
  as('swati@moveinsync.com');
  const names = app.call('listSavedLists').map((l) => l.name);
  if (names.join() !== 'Swati list') throw new Error('a member saw lists that are not theirs: ' + names.join());
  [['listSummary', [mine.id]], ['verifyListWithReoon', [mine.id]], ['archiveList', [mine.id]], ['estimateForSelection', [mine.id, ['asha@moveinsync.com']]],
    ['reviewDraft', [{ listId: mine.id, senderPool: ['asha@moveinsync.com'], subject: 's', bodySource: AUTO_BODY }]],
    ['startAutoCampaign', [{ name: 'Steal', subject: 's {{firstName}}', bodySource: AUTO_BODY, senderPool: ['asha@moveinsync.com'], listId: mine.id }]],
  ].forEach(([fn, args]) => expectErr_(() => app.call(fn, ...args), /isn't yours/, fn + ' on someone else\'s list'));
  as(ADMIN_USER);
  const all = app.call('listSavedLists').map((l) => l.name).sort().join();
  if (all !== 'L1,Mimi list,Swati list') throw new Error('an admin should see every list: ' + all);

  // campaigns: Mimi starts one; Swati cannot touch it; the admin can
  as('mimi@moveinsync.com');
  const r = w.start(mine);
  if (!r.started) throw new Error('a member could not start a campaign: ' + JSON.stringify(r));
  const camp = app.rows('Campaigns').find((c) => c.name === 'Mimi campaign');
  as('swati@moveinsync.com');
  [['stopAutoCampaign', [camp.id]], ['releaseCanary', [camp.id]], ['nudgeApproval', [camp.id]], ['logMeeting', [camp.id, 'm0@example.com']]]
    .forEach(([fn, args]) => expectErr_(() => app.call(fn, ...args), /isn't yours|Only the person who set/, fn + ' on someone else\'s campaign'));
  if (app.call('listAutoCampaigns').length !== 0) throw new Error('a member saw another member\'s campaigns');
  if (app.call('getHomeModel').campaigns.length !== 0) throw new Error('Home showed another member\'s campaign');
  as('mimi@moveinsync.com');
  if (app.call('getHomeModel').campaigns.map((c) => c.name).join() !== 'Mimi campaign') throw new Error('Home did not scope to the member\'s own campaigns (the admin\'s must not appear)');
  app.call('stopAutoCampaign', camp.id);
  as(ADMIN_USER);
  if (app.call('getHomeModel').campaigns.length < 2) throw new Error('an admin\'s Home should include everyone\'s campaigns');
});

check('roles: a member\'s Home shows only problems that touch them, and only fixes they may perform', () => {
  const w = memberWorld_();
  const { app, as } = w;
  w.adminStart(); // the admin's own campaign
  const adminCamp = app.rows('Campaigns')[0];
  as('mimi@moveinsync.com');
  const ml = app.call('createListFromCsv', 'M', w.csv('m'), 'm.csv');
  w.start(ml, { senderPool: [ADMIN_USER] });
  const mineCamp = app.rows('Campaigns').find((c) => c.name === 'Mimi campaign');
  const row = (id, kind, campaign, sender, sev = 'warn') => ({ id, kind, subject_key: id, campaign_id: campaign, sender_email: sender, people: 5, severity: sev, state: 'open',
    summary: id, detail: 'd', opened_at: new Date(Date.now() - 3600000), last_seen_at: new Date() });
  app.insert('Issues', [row('other-camp', 'queue_backlog', adminCamp.id, ''), row('mine', 'needs_release', mineCamp.id, ''), row('global', 'kill_switch_on', '', '', 'critical'),
    row('their-sender', 'agent_dead', '', ADMIN_USER, 'critical'), row('unrelated-sender', 'agent_dead', '', 'asha@moveinsync.com', 'critical')]);
  const seen = app.call('getHomeModel').issues;
  const ids = seen.map((i) => i.id).sort().join();
  if (ids !== 'global,mine,their-sender') throw new Error('wrong problems on a member\'s Home: ' + ids);
  seen.forEach((i) => i.fixes.forEach((f) => { if (!['stop', 'release', 'nudge'].includes(f.id)) throw new Error('a member was offered the fix "' + f.id + '" which is an admin\'s job'); }));
  as(ADMIN_USER);
  if (app.call('getHomeModel').issues.length !== 5) throw new Error('an admin should see all five problems');
});

check('roles: a member\'s campaign needs each sender\'s own yes — a standing blanket approval does not cover it', () => {
  const w = memberWorld_();
  const { app, as } = w;
  as('mimi@moveinsync.com');
  const ml = app.call('createListFromCsv', 'M', w.csv('m'), 'm.csv');
  const r = w.start(ml, { tzMode: 'recipient', intervalMinutes: 1 });
  if (!r.started) throw new Error('did not start: ' + JSON.stringify(r));
  const c = app.rows('Campaigns').find((x) => x.name === 'Mimi campaign');
  if (c.approval_policy !== 'each') throw new Error('policy not recorded: ' + c.approval_policy);
  if (c.created_by !== 'mimi@moveinsync.com') throw new Error('creator not recorded: ' + c.created_by);
  if (c.tz_mode !== 'sender' || String(c.interval_minutes) !== '') throw new Error('a member changed the send clock or gap: ' + c.tz_mode + '/' + c.interval_minutes);
  const st = app.call('approvalStateFromData_', c, app.call('approvalInputsFor_', c));
  if (st.ok || st.perSender[0].state !== 'waiting') throw new Error('asha\'s blanket approval carried a member\'s campaign: ' + JSON.stringify(st.perSender));
  if (!app.stats.mail.some((m) => m.to === 'asha@moveinsync.com' && /waiting for your approval/.test(m.subject))) throw new Error('asha was not asked to approve');
  // the same sender on blanket, on an admin's campaign, is still approved at once (nothing changed for operators)
  as(ADMIN_USER);
  const lst = app.call('createListFromCsv', 'A', w.csv('a'), 'a.csv');
  app.call('startAutoCampaign', { name: 'Admin campaign', subject: 'Quick note, {{firstName}}', bodySource: AUTO_BODY, senderPool: ['asha@moveinsync.com'], listId: lst.id });
  const ac = app.rows('Campaigns').find((x) => x.name === 'Admin campaign');
  if (!app.call('approvalStateFromData_', ac, app.call('approvalInputsFor_', ac)).ok) throw new Error('an operator\'s campaign lost its blanket approval');
  // and the sender's queue must actually show the member's campaign, or it would wait forever
  const gw = readFileSync('gateway/AgentApi.gs', 'utf8');
  if (!/wantsReview: asksToReview \|\| campaigns\.length > 0/.test(gw)) throw new Error('the sender\'s review queue would hide a campaign that needs their explicit yes');
});

check('roles: members cannot send as someone who is not set up, use another person\'s request, or run more than three campaigns at once', () => {
  const w = memberWorld_();
  const { app, as } = w;
  as('mimi@moveinsync.com');
  const ml = app.call('createListFromCsv', 'M', w.csv('m'), 'm.csv');
  expectErr_(() => w.start(ml, { senderPool: ['ghost@moveinsync.com'] }), /isn't set up to send/, 'an un-onboarded sender');
  expectErr_(() => w.start(ml, { requestRef: '2026-12-01 10:00|swati@moveinsync.com' }), /request isn't yours/, 'someone else\'s request');
  w.start(ml, { requestRef: '2026-12-01 10:00|mimi@moveinsync.com' }); // her own is fine
  w.start(ml); w.start(ml);
  expectErr_(() => w.start(ml), /already have 3 campaigns running/, 'a fourth campaign');
  const active = app.call('listAvailableSenders');
  if (active.some((s) => 'lastHeartbeat' in s || 'daysLeft' in s)) throw new Error('a member was shown sender machinery, not just names');
  const b = app.call('getBootstrap');
  if (b.role !== 'member' || 'seedMailboxes' in b.config || 'agentWebAppUrl' in b.config || b.campaigns.length) throw new Error('a member\'s bootstrap leaks admin detail: ' + JSON.stringify(Object.keys(b.config)));
});

check('roles: a member may add an opt-out (it only restricts), reminders are throttled, and an admin can still do everything', () => {
  const w = memberWorld_();
  const { app, as } = w;
  as('mimi@moveinsync.com');
  const r = app.call('manuallySuppressBulk', 'stop-me@example.com', 'asked');
  if (r.suppressed !== 1) throw new Error('a member could not add an opt-out: ' + JSON.stringify(r));
  if (!app.call('suppressionSet_')['stop-me@example.com']) throw new Error('the opt-out did not take effect');
  const ml = app.call('createListFromCsv', 'M', w.csv('m'), 'm.csv');
  w.start(ml);
  const camp = app.rows('Campaigns').find((c) => c.name === 'Mimi campaign');
  app.stats.mail.length = 0;
  app.call('nudgeApproval', camp.id); app.call('nudgeApproval', camp.id);
  if (app.stats.mail.filter((m) => /Reminder/.test(m.subject)).length !== 1) throw new Error('a reminder button became a way to pester someone: ' + app.stats.mail.length + ' mails');
  as(ADMIN_USER);
  app.call('listCampaigns'); app.call('listAccessGrants'); // admin-only functions still work for an admin
  if (app.call('listAccessGrants').find((g) => g.email === 'mimi@moveinsync.com').role !== 'member') throw new Error('the access list does not show roles');
});


// ───────────────────────────── Drive pull-in ─────────────────────────────

check('admin manifest scopes are exactly the known set: read-only Drive, no Drive writes, no mail reading', () => {
  const scopes = JSON.parse(readFileSync('admin/appsscript.json', 'utf8')).oauthScopes.slice().sort();
  const want = ['drive.readonly', 'script.external_request', 'script.scriptapp', 'script.send_mail', 'spreadsheets', 'userinfo.email']
    .map((x) => 'https://www.googleapis.com/auth/' + x).sort();
  if (scopes.join() !== want.join()) throw new Error('admin scopes changed — review each one on purpose:\n' + scopes.join('\n'));
  if (scopes.some((x) => /gmail|mail\.google\.com|auth\/drive(\.file|\.appdata)?$/.test(x))) throw new Error('a mail-reading or Drive-writing scope is present');
});

check('Drive links: only https Drive/Docs links parse, and folders, slides and other hosts are refused', () => {
  const { app } = memberWorld_();
  const ID = 'a1B2c3D4e5F6g7H8i9J0kLmN';
  const p = (u) => app.call('parseDriveLink_', u);
  const table = [
    [`https://drive.google.com/file/d/${ID}/view?usp=sharing`, 'file', ID], [`https://drive.google.com/open?id=${ID}`, 'file', ID],
    [`https://drive.google.com/uc?export=download&id=${ID}`, 'file', ID], [`https://docs.google.com/spreadsheets/d/${ID}/edit#gid=0`, 'sheet', ID],
    [`https://docs.google.com/document/d/${ID}/edit`, 'doc', ID], [`https://drive.google.com/drive/folders/${ID}`, 'folder', ''],
    [`https://drive.google.com/drive/u/0/folders/${ID}`, 'folder', ''], [`https://docs.google.com/presentation/d/${ID}/edit`, 'unsupported', ''],
    [`http://drive.google.com/file/d/${ID}/view`, 'other', ''], [`https://drive.google.com.evil.example/file/d/${ID}/view`, 'other', ''],
    [`https://evil.example/drive.google.com/file/d/${ID}`, 'other', ''], [`https://drive.google.com/file/d/short/view`, 'other', ''], ['not a link', 'other', ''], ['', 'other', ''],
  ];
  table.forEach(([u, kind, id]) => { const r = p(u); if (r.kind !== kind || r.id !== id) throw new Error(`${u} -> ${JSON.stringify(r)}, wanted ${kind}/${id}`); });
});

function driveWorld_() {
  const w = memberWorld_();
  const { app } = w;
  const ids = { list: 'listFileIdxlsx_aaaaaaaaaa', copy: 'copyFileIdhtml_bbbbbbbbbb', sheet: 'sheetFileId_cccccccccccc', doc: 'docFileId_dddddddddddddd',
    denied: 'deniedFileId_eeeeeeeeeee', pdf: 'pdfFileId_fffffffffffffff', big: 'bigFileId_ggggggggggggggg', trashed: 'trashedFileId_hhhhhhhhh' };
  const xlsx = readFileSync('test/fixtures/contacts.xlsx');
  const mime = { xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', html: 'text/html', sheet: 'application/vnd.google-apps.spreadsheet',
    doc: 'application/vnd.google-apps.document', pdf: 'application/pdf' };
  const FILES = {
    [ids.list]: { meta: { id: ids.list, name: 'Mimi contacts.xlsx', mimeType: mime.xlsx, size: String(xlsx.length) }, bytes: xlsx },
    [ids.copy]: { meta: { id: ids.copy, name: 'email.html', mimeType: mime.html, size: '300' }, bytes: Buffer.from('<html><body><p>Hi {{firstName}}</p><script>x()</script><p>{{unsubscribe}}</p></body></html>') },
    [ids.sheet]: { meta: { id: ids.sheet, name: 'Sheet list', mimeType: mime.sheet }, exported: 'Email,First Name\nsheet1@example.com,S1\nsheet2@example.com,S2\n' },
    [ids.doc]: { meta: { id: ids.doc, name: 'Doc copy', mimeType: mime.doc }, exported: '<html><body><p>From a doc {{unsubscribe}}</p></body></html>' },
    [ids.denied]: { denied: true }, [ids.pdf]: { meta: { id: ids.pdf, name: 'a.pdf', mimeType: mime.pdf, size: '10' }, bytes: Buffer.from('%PDF') },
    [ids.big]: { meta: { id: ids.big, name: 'huge.xlsx', mimeType: mime.xlsx, size: String(9 * 1024 * 1024) }, bytes: Buffer.from('x') },
    [ids.trashed]: { meta: { id: ids.trashed, name: 'old.xlsx', mimeType: mime.xlsx, trashed: true }, bytes: Buffer.from('x') },
  };
  const calls = [];
  const signed = (buf) => Array.from(buf, (b) => (b > 127 ? b - 256 : b));
  const resp = (code, body) => ({ getResponseCode: () => code,
    getContentText: () => (Buffer.isBuffer(body) ? body.toString('utf8') : (typeof body === 'string' ? body : JSON.stringify(body || ''))),
    getContent: () => signed(Buffer.isBuffer(body) ? body : Buffer.from(String(body))) });
  app.sandbox.ScriptApp.getOAuthToken = () => 'tok';
  app.sandbox.UrlFetchApp = { fetch(url, opts) {
    calls.push(url);
    if (!opts || !opts.headers || opts.headers.Authorization !== 'Bearer tok') return resp(401, '');
    const m = /\/files\/([^/?]+)(\/export)?(\?.*)?$/.exec(url);
    const f = m && FILES[decodeURIComponent(m[1])];
    if (!f) return resp(404, '');
    if (f.denied) return resp(403, '');
    if (m[3] && /fields=/.test(m[3])) return resp(200, f.meta);
    return resp(200, m[2] ? f.exported : f.bytes);
  } };
  const url = (id) => `https://drive.google.com/file/d/${id}/view?usp=sharing`;
  const requests = [
    { ref: 'r-mimi', requesterEmail: 'mimi@moveinsync.com', requesterName: 'Mimi', contactLinks: [url(ids.list)], copyLinks: [url(ids.copy)] },
    { ref: 'r-swati', requesterEmail: 'swati@moveinsync.com', requesterName: 'Swati', contactLinks: [url(ids.sheet)], copyLinks: [`https://docs.google.com/document/d/${ids.doc}/edit`] },
    { ref: 'r-bad', requesterEmail: 'mimi@moveinsync.com', requesterName: 'Mimi', contactLinks: [url(ids.denied), `https://drive.google.com/drive/folders/${ids.list}`, 'https://evil.example/x.xlsx', url(ids.big)],
      copyLinks: [url(ids.pdf), url(ids.trashed), url(ids.list)] },
  ];
  app.sandbox.campaignRequests_ = () => requests;
  return { ...w, ids, calls, url };
}

check('Drive pull-in: a member reads their own request\'s files, only ids from the request row are ever fetched, and the read is logged', () => {
  const w = driveWorld_();
  const { app, as, ids, calls } = w;
  as('mimi@moveinsync.com');
  const seen = app.call('inspectRequestLinks', 'r-mimi');
  if (seen.links.length !== 2 || !seen.links.every((l) => l.usable)) throw new Error('links not usable: ' + JSON.stringify(seen.links));
  const made = app.call('importListFromRequest', 'r-mimi', 0, 'From Mimi\'s request');
  if (made.saved !== 3 || made.fileName !== 'Mimi contacts.xlsx') throw new Error('list not imported: ' + JSON.stringify(made));
  const list = app.rows('Lists').find((l) => l.id === made.id);
  if (list.created_by !== 'mimi@moveinsync.com' || list.source_file !== 'Mimi contacts.xlsx') throw new Error('list owner/source wrong: ' + JSON.stringify(list));
  const copy = app.call('importCopyFromRequest', 'r-mimi', 1);
  if (/script|<html|<body/i.test(copy.fragment) || !/Hi \{\{firstName\}\}/.test(copy.fragment)) throw new Error('copy not cleaned: ' + copy.fragment);
  // containment: every request went to the Drive API for an id that is on that request's own links
  if (!calls.length || calls.some((u) => !u.startsWith('https://www.googleapis.com/drive/v3/files/'))) throw new Error('a call left the Drive API: ' + calls.join('\n'));
  calls.forEach((u) => { if (![ids.list, ids.copy].some((id) => u.includes('/files/' + id))) throw new Error('fetched a file that is not on the request: ' + u); });
  if (!JSON.stringify(app.rows('Events')).includes('drive_read')) throw new Error('the read was not written to the audit log');
});

check('Drive pull-in: other people\'s requests, bad references and wrong roles are refused', () => {
  const w = driveWorld_();
  const { app, as, calls } = w;
  as('mimi@moveinsync.com');
  expectErr_(() => app.call('inspectRequestLinks', 'r-swati'), /isn't yours/, 'someone else\'s request');
  expectErr_(() => app.call('importListFromRequest', 'r-swati', 0), /isn't yours/, 'importing from someone else\'s request');
  expectErr_(() => app.call('importListFromRequest', 'https://drive.google.com/file/d/listFileIdxlsx_aaaaaaaaaa/view', 0), /wasn't found/, 'a link passed as the request');
  expectErr_(() => app.call('importListFromRequest', 'r-mimi', 7), /no such link/, 'an index off the end');
  expectErr_(() => app.call('importCopyFromRequest', 'r-mimi', 0), /isn't the email copy/, 'a list link used as email copy');
  expectErr_(() => app.call('importListFromRequest', 'r-mimi', 1), /isn't the contact list/, 'an email link used as the list');
  if (calls.length) throw new Error('Drive was called before the request was authorised: ' + calls.join(' '));
  as('swati@moveinsync.com');
  expectErr_(() => app.call('inspectRequestLinks', 'r-mimi'), /isn't yours/, 'swati on mimi\'s request');
  as(ADMIN_USER);
  if (app.call('inspectRequestLinks', 'r-swati').links.length !== 2) throw new Error('an admin should be able to use any request');
  as('stranger@moveinsync.com');
  expectErr_(() => app.call('inspectRequestLinks', 'r-mimi'), /Not authorized/, 'a stranger');
});

check('Drive pull-in: every way a file can be unusable gives a plain reason, and non-Google links are never fetched', () => {
  const w = driveWorld_();
  const { app, as, calls } = w;
  as('mimi@moveinsync.com');
  const links = app.call('inspectRequestLinks', 'r-bad').links;
  const why = links.map((l) => l.why);
  const want = [/isn't shared/, /folder/, /isn't a Google Drive link/, /over 8 MB/, /different kind|only read/, /bin/, /meant to be the email/];
  want.forEach((re, i) => { if (links[i].usable || !re.test(why[i])) throw new Error(`link ${i} should be refused with ${re}: ${JSON.stringify(links[i])}`); });
  if (calls.some((u) => /evil\.example/.test(u))) throw new Error('fetched a non-Google link');
  if (calls.some((u) => /folders/.test(u))) throw new Error('tried to fetch a folder');
  expectErr_(() => app.call('importListFromRequest', 'r-bad', 0), /isn't shared/, 'importing an unshared file');
  // Google Sheets and Docs come through their export endpoints
  as('swati@moveinsync.com');
  const sheet = app.call('importListFromRequest', 'r-swati', 0, 'From a sheet');
  if (sheet.saved !== 2) throw new Error('a Google Sheet list was not read: ' + JSON.stringify(sheet));
  const doc = app.call('importCopyFromRequest', 'r-swati', 1);
  if (!/From a doc/.test(doc.fragment)) throw new Error('a Google Doc was not read: ' + doc.fragment);
});


// ───────────────────────────── untidy contact files ─────────────────────────────

check('contact files: untidy exports import — title rows, semicolons, tabs, an unlabelled email column — and say what they did', () => {
  const app = seededCampaign_();
  const info = (name, text) => app.call('contactFileInfo_', name, 'csv', text);
  // a tidy file is returned byte for byte
  const tidy = 'Email,First Name,Company\nann@example.com,Ann,"Acme, Inc"\n';
  if (info('tidy.csv', tidy).csv !== tidy || info('tidy.csv', tidy).guessed) throw new Error('a tidy file was rewritten');
  // title rows above the headings
  const titled = 'MFG activity report\nGenerated 12-11-2026\nName,Email Address,Company\nAnn,ann@example.com,"Acme, Inc"\nBo,bo@example.com,Beta\n';
  const t = app.call('createListFromFile', 'Titled', 'titled.csv', 'csv', titled);
  if (t.saved !== 2) throw new Error('a title row above the headings broke the import: ' + JSON.stringify(t));
  if (!app.rows('ListMembers').some((m) => m.email === 'ann@example.com' && m.company === 'Acme, Inc')) throw new Error('a quoted comma was damaged');
  // semicolons (some locales) and tabs
  const semi = app.call('createListFromFile', 'Semi', 'semi.csv', 'csv', 'Name;E-mail;Company\nAnn;s1@example.com;Acme\nBo;s2@example.com;Beta\n');
  if (semi.saved !== 2) throw new Error('a semicolon-separated file failed: ' + JSON.stringify(semi));
  const tab = app.call('createListFromFile', 'Tabbed', 'tab.csv', 'csv', 'Name\tEmail\tCompany\nAnn\tt1@example.com\tAcme\n');
  if (tab.saved !== 1) throw new Error('a tab-separated file failed: ' + JSON.stringify(tab));
  // no heading names an email column, but exactly one column is full of addresses
  const guess = app.call('createListFromFile', 'Guess', 'g.csv', 'csv', 'Name,Work Mail,Company\nAnn,g1@example.com,Acme\nBo,g2@example.com,Beta\nCy,not given,Gamma\n');
  if (guess.saved !== 2 || guess.emailColumn !== 'Work Mail') throw new Error('the email-looking column was not used or not reported: ' + JSON.stringify(guess));
  // refuse to guess between two
  expectErr_(() => app.call('createListFromFile', 'Two', 'two.csv', 'csv', 'Name,Home,Office\nAnn,a@example.com,b@example.com\nBo,c@example.com,d@example.com\n'),
    /More than one column .*Home, Office/, 'two email-looking columns');
  // nothing email-like: say what we saw, and where the template is
  const none = (() => { try { app.call('createListFromFile', 'None', 'MFG_AZAM_activity.csv', 'csv', 'Name,Company,Phone\nAnn,Acme,123\n'); return ''; } catch (e) { return e.message; } })();
  if (!/MFG_AZAM_activity\.csv/.test(none) || !/Name, Company, Phone/.test(none) || !/sample template/.test(none) || !/email column/.test(none)) throw new Error('the error does not help: ' + none);
});

check('contact files: the sample template\'s headings are all ones the importer understands, and both upload screens offer it', () => {
  const app = seededCampaign_();
  const kit = readFileSync('admin/ui/UiKit.html', 'utf8');
  const m = kit.match(/\\uFEFF([^'\\]+)\\r\\n/);
  if (!m) throw new Error('the template headings were not found in UiKit');
  const got = m[1].split(',').map((h) => app.call('canonicalCsvColumn_', h));
  if (got.join() !== 'email,first_name,last_name,company,title') throw new Error('template headings are not understood: ' + got.join());
  ['NewCampaign', 'Lists'].forEach((f) => { if (!/ui\.downloadSampleList/.test(readFileSync(`admin/ui/${f}.html`, 'utf8'))) throw new Error(f + ' does not offer the template'); });
});


check('test emails are spread over minutes per sender, and show a real recipient\'s details instead of the placeholder "Sam"', () => {
  const w = autoWorld_({ senders: [ADMIN_USER, 'asha@moveinsync.com'], people: 6 });
  // Only one company inbox is configured now that the personal Gmail seed is gone; spreading needs at least two to be observable.
  w.app.eval("SEED_MAILBOXES.push('seed-outlook@moveinsync.com')");
  w.start(); w.advance();
  const seeds = w.seeds();
  if (seeds.length < 4) throw new Error('expected test emails from both senders to several inboxes, got ' + seeds.length);
  const by = {};
  seeds.forEach((q) => { (by[q.sender_email] = by[q.sender_email] || []).push(new Date(q.due_at_utc).getTime()); });
  if (Object.keys(by).length !== 2) throw new Error('both senders should send a test');
  Object.keys(by).forEach((sender) => {
    const ts = by[sender].sort((a, b) => a - b);
    if (ts.length < 2) throw new Error('only one test inbox is configured, so spreading cannot be checked');
    for (let i = 1; i < ts.length; i++) {
      const gap = ts[i] - ts[i - 1];
      if (gap < 44000 || gap > 136000) throw new Error(`${sender}: test emails ${i - 1}→${i} are ${Math.round(gap / 1000)}s apart, expected 45–135s (a burst reads as a blast)`);
    }
  });
  const firsts = Object.values(by).map((ts) => ts[0]);
  if (Math.max(...firsts) - Math.min(...firsts) > 5000) throw new Error('different senders should start their tests together');

  // the gateway fills a campaign's test email from the campaign's first real person
  const g = createFakeApps({ project: 'gateway' }); g.bootstrap();
  g.insert('Recipients', [{ id: 'c1-r1', campaign_id: 'c1', email: 'ann@example.com', first_name: 'Ann', last_name: 'Lee', company: 'Acme', title: 'CTO', custom: { Region: 'South' } }]);
  const real = g.call('syntheticSeedRecipient_', 'seed:me@x.com', 'c1');
  if (real.first_name !== 'Ann' || real.company !== 'Acme' || real.custom.Region !== 'South') throw new Error('the test email did not use the real recipient: ' + JSON.stringify(real));
  if (real.email !== 'me@x.com') throw new Error('the test email must still go to the seed inbox, not to the real person: ' + real.email);
  [['seed:me@x.com', ''], ['seed:me@x.com', 'c9']].forEach(([id, camp]) => {
    if (g.call('syntheticSeedRecipient_', id, camp).first_name !== 'Sam') throw new Error('with no real recipient the placeholder should be used');
  });
});


check('tracking relay (container): a real GIF, only well-formed ids relayed, never fails the image, capped, and pointed at the live gateway', async () => {
  const cfg = readFileSync('shared/Config.gs', 'utf8');
  const gw = (cfg.match(/const CENTRAL_WEBAPP_URL\s*=\s*'([^']+)'/) || [])[1];
  process.env.RELAY_NO_LISTEN = '1'; // importing it must not open a port inside the test run
  const { createRelay, DEFAULT_GATEWAY_URL } = await import('../tracking-relay/server.mjs');
  if (!gw || DEFAULT_GATEWAY_URL !== gw) throw new Error('the relay does not point at CENTRAL_WEBAPP_URL (the gateway the tool actually uses)');
  const http = await import('node:http');
  const forwarded = [];
  let hang = false;
  const fetchImpl = async (u) => { forwarded.push(String(u)); if (hang) return new Promise(() => {}); throw new Error('gateway down'); }; // the relay must survive both
  const server = createRelay({ gatewayUrl: gw, fetchImpl });
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  const get = (path, method = 'GET') => new Promise((res, rej) => {
    const rq = http.request({ port, path, method }, (r) => { const parts = []; r.on('data', (d) => parts.push(d)); r.on('end', () => res({ status: r.statusCode, headers: r.headers, body: Buffer.concat(parts) })); });
    rq.on('error', rej); rq.end();
  });
  const settle = () => new Promise((r) => setTimeout(r, 60));
  try {
    const good = '0123456789abcdef0123456789abcdef';
    const r = await get('/o.gif?px=' + good);
    if (r.status !== 200 || r.headers['content-type'] !== 'image/gif') throw new Error('not a real image: ' + r.status + ' ' + r.headers['content-type']);
    if (!/no-store/.test(r.headers['cache-control'])) throw new Error('must not be cacheable, or a second open cannot register');
    if (r.body.slice(0, 3).toString() !== 'GIF') throw new Error('body is not a GIF');
    await settle();
    if (forwarded.length !== 3 || !forwarded.every((u) => u.startsWith(gw) && u.includes('px=' + good))) throw new Error('a good id should be relayed (3 tries) to the gateway: ' + forwarded.join(' '));
    await get('/o.gif?px=' + good); await settle();
    if (forwarded.length !== 3) throw new Error('the same id seen again within seconds should not be relayed twice');
    forwarded.length = 0;
    for (const bad of ['', 'short', 'ZZZZ' + good.slice(4), good + 'ff', '../../etc/passwd']) { await get('/o.gif?px=' + encodeURIComponent(bad)); }
    await settle();
    if (forwarded.length) throw new Error('a malformed id was relayed: ' + forwarded.join(' '));
    if ((await get('/healthz')).status !== 200 || (await get('/')).status !== 200) throw new Error('no health endpoint for the platform (/healthz and / should both answer 200)');
    if ((await get('/admin')).status !== 404 || (await get('/o.gif?px=' + good, 'POST')).status !== 404) throw new Error('only GET/HEAD of the pixel and /healthz should answer');
    // the platform routes a context path and may or may not strip it: both forms must work
    if ((await get('/pixel/healthz')).status !== 200) throw new Error('/pixel/healthz should answer (context path not stripped)');
    forwarded.length = 0;
    const ctxId = 'fedcba9876543210fedcba9876543210';
    const ctx = await get('/pixel/o.gif?px=' + ctxId);
    await settle();
    if (ctx.status !== 200 || ctx.headers['content-type'] !== 'image/gif' || !forwarded.some((u) => u.includes('px=' + ctxId))) throw new Error('/pixel/o.gif should serve the image and relay the id');
    const relaySrc = readFileSync('tracking-relay/server.mjs', 'utf8');
    if (!/process\.env\.PORT \|\| 3000/.test(relaySrc)) throw new Error('the default port should be 3000, the platform\'s Node default');
    const pkg = JSON.parse(readFileSync('tracking-relay/package.json', 'utf8'));
    if (pkg.scripts.start !== 'node server.mjs' || !pkg.scripts.build) throw new Error('package.json needs start and build scripts for a Node central build');
    const head = await get('/o.gif', 'HEAD');
    if (head.status !== 200 || head.body.length) throw new Error('HEAD should return the headers and no body');
    // a flood of made-up (but well-formed) ids cannot become a flood at the gateway
    hang = true; forwarded.length = 0;
    for (let i = 0; i < 60; i++) await get('/o.gif?px=' + i.toString(16).padStart(32, 'a'));
    await settle();
    if (forwarded.length !== 25) throw new Error('forwards in flight should be capped at 25, got ' + forwarded.length);
  } finally { server.closeAllConnections(); server.close(); }
});

check('open rate on Home/Campaigns: likely-read opens match the Results tab, automatic opens are not counted as read, and off / nothing-sent are stated honestly', () => {
  const w = issueWorld_();
  const { app, now } = w;
  app.insert('Senders', [w.sender('asha@moveinsync.com')]);
  app.insert('Campaigns', [w.camp('c1', { track_opens: true }), w.camp('c2', { track_opens: false }), w.camp('c3', { track_opens: true })]);
  const rec = (c, n) => Array.from({ length: n }, (_, i) => ({ id: `${c}-r${i}`, campaign_id: c, email: `${c}p${i}@example.com`, first_name: 'P', status: 'sent', custom: {} }));
  app.insert('Recipients', [...rec('c1', 5), ...rec('c2', 2), ...rec('c3', 2)]);
  const sent = (c, n) => Array.from({ length: n }, (_, i) => ({ id: `${c}-q${i}`, campaign_id: c, recipient_id: `${c}-r${i}`, sender_email: 'asha@moveinsync.com', due_at_utc: now, status: 'sent', sent_at: now }));
  app.insert('Queue', [...sent('c1', 4), ...sent('c2', 2)]); // c3 has nothing sent yet
  const ev = (c, r, machine, kind = 'open') => ({ ts: now, kind, campaign_id: c, recipient_id: `${c}-r${r}`, sender_email: 'asha@moveinsync.com', url: '', user_agent: 'x', machine_suspected: machine });
  app.insert('Tracking', [ev('c1', 0, false), ev('c1', 0, false), ev('c1', 1, 'TRUE'), ev('c1', 2, 'FALSE'), ev('c1', 0, false, 'click'), ev('c2', 0, false), ev('c3', 0, false)]);

  const m = app.call('buildHomeModel_', now);
  const by = (id) => m.campaigns.find((c) => c.id === id).metrics.opens;
  const o = by('c1');
  if (o.state !== 'measured' || o.count !== 2 || o.any !== 3 || o.of !== 4 || o.pct !== 50) throw new Error('c1 opens wrong: ' + JSON.stringify(o));
  if (o.via !== 'own') throw new Error('opens are counted via our own address now, so the tile must not carry the "via a Google address" caveat: ' + o.via);
  // the same number as the Results tab (same rule, same denominator)
  const r = app.call('campaignResults', 'c1');
  if (r.rates.humanOpenRate !== o.pct || r.totals.openedHumanUnique !== o.count || r.totals.openedUnique !== o.any) throw new Error('Home and Results disagree: ' + JSON.stringify({ home: o, results: r.rates }));
  // tracking switched off for the campaign: never a 0%
  const off = by('c2');
  if (off.state !== 'unavailable' || /%/.test(JSON.stringify(off)) || !/off/i.test(off.why)) throw new Error('an untracked campaign should say so, not show a rate: ' + JSON.stringify(off));
  // nothing sent: no division by zero, no fake rate
  const none = by('c3');
  if (none.state !== 'measured' || none.of !== 0 || none.pct !== 0) throw new Error('nothing-sent case wrong: ' + JSON.stringify(none));
  // the opens metric sits beside the others
  // clicks: c1 has link-click counting off (the default), so it says so and shows no rate
  const noClicks = m.campaigns.find((c) => c.id === 'c1').metrics.clicks;
  if (noClicks.state !== 'unavailable' || /%/.test(JSON.stringify(noClicks))) throw new Error('clicks should say "not counted" when link counting is off: ' + JSON.stringify(noClicks));
  if (Object.keys(m.campaigns[0].metrics).sort().join() !== 'bounces,clicks,meetings,opens,replies') throw new Error('metrics keys: ' + Object.keys(m.campaigns[0].metrics));
  // the page words each state (so a state cannot silently render as blank)
  const home = readFileSync('admin/ui/Home.html', 'utf8');
  ['Not counted', 'Nothing sent yet', 'likely read', 'look automatic', 'counted via a Google address'].forEach((txt) => { if (!home.includes(txt)) throw new Error('the Opens tile never says "' + txt + '"'); });
});


check('calendar dates shown to people are India dates, never a UTC day early (a Monday finish must not read as Sunday)', () => {
  const { app } = memberWorld_();
  const friday = new Date(2026, 11, 18, 14, 0, 0); // Fri 18 Dec 2026, India time
  const got = [0, 1, 2, 5].map((n) => app.call('localDate_', app.call('businessDayOffset_', friday, n)));
  if (got.join() !== '2026-12-18,2026-12-21,2026-12-22,2026-12-25') throw new Error('wrong working days: ' + got.join());
  if (app.call('localDate_', new Date(2026, 11, 21, 0, 30, 0)) !== '2026-12-21') throw new Error('just after midnight is still that day');
  const review = readFileSync('admin/Review.gs', 'utf8');
  if (!/finishesOn = localDate_\(finish\)/.test(review)) throw new Error('the Checks screen formats the finish date in UTC again');
});


check('tracking relay listens when a process manager loads it from a wrapper (the platform runs it under PM2), not only when launched directly', async () => {
  const { spawn } = await import('node:child_process');
  const env = { ...process.env, PORT: '0' };
  delete env.RELAY_NO_LISTEN;
  // loaded indirectly, as PM2's wrapper does: process.argv[1] is not server.mjs
  const child = spawn(process.execPath, ['--input-type=module', '-e', "await import('./tracking-relay/server.mjs')"], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  try {
    for (let i = 0; i < 60 && !/listening on/.test(out); i++) await new Promise((r) => setTimeout(r, 50));
    if (!/listening on/.test(out)) throw new Error('loaded through a wrapper, the relay never started listening: ' + (out || '(no output)'));
  } finally { child.kill('SIGKILL'); }
});


check('open pixel: sent mail loads it from links.moveinsync.com, clicks still go through the gateway, and a wrong address is caught', () => {
  const OWN = 'https://links.moveinsync.com/o.gif';
  const id = '0123456789abcdef0123456789abcdef';
  const config = readFileSync('shared/Config.gs', 'utf8');
  const tracking = readFileSync('shared/Tracking.gs', 'utf8');
  // Builds the email the way the sender does and returns what is wrong with it ('' = fine).
  const problem = (cfgSrc) => {
    const ctx = vm.createContext({ Utilities: { getUuid: () => 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' } });
    vm.runInContext(cfgSrc, ctx); vm.runInContext(tracking, ctx);
    const gw = vm.runInContext('CENTRAL_WEBAPP_URL', ctx);
    const html = vm.runInContext(`applyTracking_('<body><a href="https://example.com/x">x</a></body>', '${id}', CENTRAL_WEBAPP_URL, `
      + '{ trackOpens: true, trackClicks: true, pixelBaseUrl: pixelBaseUrl_() })', ctx);
    const imgs = html.match(/<img\b[^>]*>/gi) || [];
    if (imgs.length !== 1) return imgs.length + ' tracking images instead of one';
    // Rotated (see the rotation check): our own host, the id in the path, a shape the relay answers.
    if (!new RegExp(`src="https://links\\.moveinsync\\.com/[a-z]/${id}(/[a-z0-9-]+)?\\.(gif|png)"`).test(imgs[0])) return 'the image is not loaded from ' + OWN + ': ' + imgs[0];
    if (!html.includes(`href="${gw}?ln=${id}`)) return 'tracked links no longer go through the gateway';
    return '';
  };
  const p = problem(config);
  if (p) throw new Error(p);
  // Broken on purpose: each of these must be caught, or the check above proves nothing.
  const line = `const TRACKING_PIXEL_BASE = '${OWN}';`;
  if (config.split(line).length !== 2) throw new Error('could not find the TRACKING_PIXEL_BASE line to break');
  ['', 'http://links.moveinsync.com/o.gif', 'https://links.moveinsync.com', 'https://links.moveinsync.com/o.gif?x=1',
    'https://links.moveinsync.com.example.com/o.gif', 'https://mis-outreach-pixel.moveinsync.com/o.gif'].forEach((bad) => {
    if (!problem(config.replace(line, `const TRACKING_PIXEL_BASE = '${bad}';`))) throw new Error('a wrong tracking address was not caught: "' + bad + '"');
  });
  if (!/pixelBaseUrl:\s*pixelBaseUrl_\(\)/.test(stripComments_(readFileSync('agent/Sender.gs', 'utf8')))) throw new Error('the sender does not pass the tracking address when it builds the email');
});


check('deploy-all.sh checks everything before it changes anything, and only ever updates the three existing deployments', () => {
  const script = readFileSync('scripts/deploy-all.sh', 'utf8');
  const handoff = readFileSync('docs/HANDOFF.md', 'utf8');
  const gatewayUrl = (readFileSync('shared/Config.gs', 'utf8').match(/const CENTRAL_WEBAPP_URL\s*=\s*'([^']+)'/) || [])[1] || '';
  const problem = (src) => {
    const code = src.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    if (!/^set -euo pipefail$/m.test(code)) return 'does not stop on an error';
    for (const [name, project] of [['GATEWAY_ID', 'gateway'], ['AGENT_ID', 'agent'], ['ADMIN_ID', 'admin']]) {
      const id = (code.match(new RegExp(`^${name}="(AKfy[\\w-]+)"$`, 'm')) || [])[1];
      const row = handoff.split('\n').find((l) => l.startsWith(`| **${project}/**`)) || '';
      if (!id || !row.includes(`/s/${id}/exec`)) return `${name} is not the live ${project} deployment in docs/HANDOFF.md`;
      if (project === 'gateway' && !gatewayUrl.includes(`/s/${id}/exec`)) return 'GATEWAY_ID is not the gateway the tool calls';
    }
    const deploys = code.match(/clasp deploy\b[^\n]*/g) || [];
    if (!deploys.length || deploys.some((d) => !/--deploymentId "\$\(id_for "\$p"\)"/.test(d))) return 'a deploy without an existing deployment id would create a new URL';
    const firstPush = code.indexOf('clasp push');
    const gates = ['node test/qa.mjs', '"200 image/gif"', 'clasp list-deployments'].map((g) => code.indexOf(g));
    if (firstPush < 0 || gates.some((g) => g < 0 || g > firstPush)) return 'something is pushed before the tests, the image check and the deployment check';
    return '';
  };
  const p = problem(script);
  if (p) throw new Error(p);
  // Broken on purpose: each of these must be caught.
  const broken = {
    'no stop on error': script.replace('set -euo pipefail', 'set -u'),
    'new deployment': script.replace('--deploymentId "$(id_for "$p")" ', ''),
    'swapped ids': script.replace('AGENT_ID="AKfycbxP0', 'AGENT_ID="AKfycbyLM'),
    'no tests': script.replace('node test/qa.mjs', 'true'),
    'no image check': script.replace('"200 image/gif"', '"$answer"'),
    'no deployment check': script.replace('clasp list-deployments', 'clasp --version'),
    'push first': script.replace('# 1. Tests', '(cd admin && npx clasp push --force)'),
  };
  for (const [what, src] of Object.entries(broken)) {
    if (src === script) throw new Error('could not break the script for: ' + what);
    if (!problem(src)) throw new Error('not caught: ' + what);
  }
});

// ───── the test email and first-five check are optional; results per person; a 200-person run on a simulated clock ─────

check('skipping the checks is a choice: an admin who ticks it gets everyone scheduled on approval, no test email, no first five; a member never can', () => {
  const w = autoWorld_();
  const r = w.start({ skipChecks: true });
  if (!r.started) throw new Error('did not start: ' + JSON.stringify(r));
  if (!/released without checks/.test(w.advance())) throw new Error('an approved skip-checks campaign did not go straight to sending');
  if (w.camp().status !== 'running') throw new Error('status should be running, is ' + w.camp().status);
  if (w.seeds().length !== 0) throw new Error('a test email was queued although the checks were skipped');
  if (w.prospects().length !== 12) throw new Error('everyone should be scheduled at once, got ' + w.prospects().length + ' of 12');
  const row = w.app.call('listAutoCampaigns')[0];
  if (row.steps.join() !== 'Approval,Sending,Done' || row.step !== 1) throw new Error('the progress rail still shows the skipped steps: ' + JSON.stringify([row.steps, row.step]));
  // unticked (the default) nothing changes: the test email still goes first
  const d = autoWorld_(); d.start();
  if (!/seeding started/.test(d.advance())) throw new Error('the default flow no longer sends the test email first');
  // a member cannot switch the checks off, whatever the browser sends
  const m = memberWorld_();
  m.as('mimi@moveinsync.com');
  const list = m.app.call('createListFromCsv', 'Mine', m.csv('mm'), 'm.csv');
  m.start(list, { skipChecks: true });
  const mine = m.app.rows('Campaigns').find((c) => c.name === 'Mimi campaign');
  if (m.app.call('skipsChecks_', mine)) throw new Error('a member switched off the test email and the first-five check');
  // the Send screen offers it
  if (!readFileSync('admin/ui/NewCampaign.html', 'utf8').includes('id="ncSkip"')) throw new Error('the Send screen has no "skip the checks" box');
});

check('results by person: who opened, clicked and replied is listed by name, downloadable, and only for your own campaign', () => {
  const w = issueWorld_();
  const { app, now } = w;
  app.insert('Senders', [w.sender('asha@moveinsync.com', { capabilities: { signals: true } })]);
  app.insert('Campaigns', [w.camp('c1', { track_opens: true, track_clicks: true })]);
  const names = ['Asha', 'Bala', 'Chitra', 'Dev'];
  app.insert('Recipients', names.map((n, i) => ({ id: `c1-r${i}`, campaign_id: 'c1', email: `${n.toLowerCase()}@example.com`, first_name: n, last_name: 'Rao',
    company: 'Acme, Inc', status: i === 2 ? 'replied' : (i === 3 ? 'bounced' : 'sent'), custom: {} })));
  app.insert('Queue', names.map((n, i) => ({ id: `c1-q${i}`, campaign_id: 'c1', recipient_id: `c1-r${i}`, sender_email: 'asha@moveinsync.com', due_at_utc: now, status: 'sent', sent_at: now })));
  const ev = (r, kind, machine = false, url = '') => ({ ts: now, kind, campaign_id: 'c1', recipient_id: `c1-r${r}`, sender_email: 'asha@moveinsync.com', url, user_agent: 'x', machine_suspected: machine });
  app.insert('Tracking', [ev(0, 'open'), ev(0, 'click', false, 'https://moveinsync.com'), ev(1, 'open', 'TRUE'), ev(2, 'open')]);
  app.insert('Signals', [{ ts: now, sender_email: 'asha@moveinsync.com', kind: 'reply', gmail_message_id: 'g', in_reply_to: '<x>', from_header: 'c', matched_recipient_id: 'c1-r2' }]);

  const r = app.call('campaignResults', 'c1');
  const by = (n) => r.rows.find((x) => x.name === n + ' Rao');
  if (!by('Asha').opened || !by('Asha').clicked || by('Asha').replied) throw new Error('Asha opened and clicked: ' + JSON.stringify(by('Asha')));
  if (by('Bala').opened || !by('Bala').openedAuto) throw new Error('an automatic open must not be listed as a person opening: ' + JSON.stringify(by('Bala')));
  if (!by('Chitra').replied || !by('Chitra').repliedAt) throw new Error('Chitra replied, with a time: ' + JSON.stringify(by('Chitra')));
  if (!by('Dev').bounced) throw new Error('Dev bounced');
  // Home's Clicks tile says the same thing
  const clicks = app.call('buildHomeModel_', now).campaigns.find((c) => c.id === 'c1').metrics.clicks;
  if (clicks.state !== 'measured' || clicks.count !== 1 || clicks.of !== 4 || clicks.pct !== 25) throw new Error('Clicks tile wrong: ' + JSON.stringify(clicks));
  // the download: plain yes/no columns, one line per person, names with commas intact
  const csv = app.call('exportCampaignCsv', 'c1');
  const lines = csv.csv.replace(/^﻿/, '').split('\r\n');
  const head = lines[0].split(',');
  ['opened', 'clicked', 'replied', 'bounced', 'clicked_links', 'replied_at'].forEach((h) => { if (!head.includes(h)) throw new Error('the download has no "' + h + '" column'); });
  if (lines.length !== 5) throw new Error('expected a header and 4 people, got ' + lines.length + ' lines');
  const asha = lines.find((l) => l.startsWith('asha@example.com'));
  if (!/"Acme, Inc"/.test(asha) || !/,yes,yes,no,no,/.test(asha) || !asha.includes('https://moveinsync.com')) throw new Error('Asha\'s line is wrong: ' + asha);
  // the Campaigns screen shows it, with a download button
  const page = readFileSync('admin/ui/Campaigns.html', 'utf8');
  ['cmPeople', 'cmExport', 'campaignResults', 'exportCampaignCsv', 'Clicked', 'Replied'].forEach((t) => { if (!page.includes(t)) throw new Error('the Campaigns screen is missing ' + t); });
  // someone else's campaign is refused
  app.call('grantAccess', 'mimi@moveinsync.com', 30, 'test', 'member');
  app.state.user = 'mimi@moveinsync.com';
  expectErr_(() => app.call('campaignResults', 'c1'), /isn't yours/, 'a member reading another person\'s campaign');
  expectErr_(() => app.call('exportCampaignCsv', 'c1'), /isn't yours/, 'a member downloading another person\'s campaign');
});

/**
 * The console and the gateway on ONE fake Sheet, with a clock the test moves. `agentTick` does what a sender's app
 * does every five minutes: ask for work, refuse anything outside 9-5 on a weekday, fill the email in, report it sent.
 */
function simWorld_(people, t0) {
  const tables = new Map();
  const senders = [ADMIN_USER, 'asha@moveinsync.com'];
  const app = createFakeApps({ user: senders[0], tables });
  const gw = createFakeApps({ project: 'gateway', tables });
  const CLOCK = `(function () { const R = Date; globalThis.__now = ${t0};
    globalThis.Date = class extends R {
      constructor(...a) { if (a.length === 0) super(globalThis.__now); else super(...a); }
      static now() { return globalThis.__now; }
      static [Symbol.hasInstance](v) { return Object.prototype.toString.call(v) === '[object Date]'; }
    }; })()`;
  [app, gw].forEach((a) => a.eval(CLOCK));
  let nowMs = t0;
  const setNow = (ms) => { nowMs = ms; app.sandbox.__now = ms; gw.sandbox.__now = ms; };
  app.bootstrap();
  const SECRET = 'k';
  senders.forEach((email, i) => {
    app.insert('Senders', [{ email, display_name: 'S' + i, status: 'active', ramp_start_date: new Date(t0 - 30 * 864e5), timezone: 'Asia/Kolkata',
      last_heartbeat: new Date(t0), sends_expire_at: '', capabilities: { signals: false }, secret_hash: gw.call('sha256Hex_', SECRET) }]);
    app.insert('Delegations', [{ id: 'dg' + i, requested_by: senders[0], delegator_email: email, status: 'approved', approval_mode: 'blanket', days_requested: 14, days_approved: 14 }]);
  });
  const list = app.call('createListFromCsv', 'Two hundred', people.csv, 'p.csv');
  const ist = (ms) => { const d = new Date(ms + 5.5 * 3600000); return { day: d.toISOString().slice(0, 10), hour: d.getUTCHours(), dow: d.getUTCDay() }; };
  const inWindow = (ms) => { const p = ist(ms); return p.dow >= 1 && p.dow <= 5 && p.hour >= 9 && p.hour < 17; };
  const sends = []; // { email, sender, at, subject, html }
  const agentTick = () => {
    senders.forEach((email) => {
      gw.call('updateRow_', 'Senders', email, { last_heartbeat: new Date(nowMs) });
      gw.call('pollDueJobs', email, SECRET).forEach((job) => {
        if (!job.skipSendWindow && !inWindow(nowMs)) return; // left pending, exactly as the sender's app does
        const extras = { unsubscribe: email.split('@')[0] + '+unsub@moveinsync.com' };
        const rendered = gw.call('render_', job.campaign.body_source, job.recipient, extras, { preheader: job.campaign.preheader });
        const subject = gw.call('applyMerge_', job.campaign.subject, gw.call('mergeDataForRecipient_', job.recipient, extras), { escape: false });
        gw.call('reportSent', email, SECRET, job.queueId, '<' + job.queueId + '@sim>');
        if (!job.skipSendWindow) sends.push({ email: job.recipient.email, sender: email, at: nowMs, subject, html: rendered.html });
      });
    });
  };
  return { app, gw, senders, list, setNow, now: () => nowMs, ist, inWindow, agentTick, sends };
}

function twoHundredPeople_() {
  // Deliberately untidy, the way a real export is: accents, an apostrophe, an ampersand, a comma inside a company
  // name, a one-word name, and a custom column the email uses.
  const firsts = ['Aarav', 'Zoë', 'D\'Arcy', 'José', 'Ngozi', 'Li', 'Søren', 'Anne-Marie'];
  const companies = ['Acme & Sons', '"Smith, Jones LLP"', 'Tata <Digital>', 'Société Générale', 'O\'Reilly Media', 'MoveInSync'];
  const cities = ['Bengaluru', 'São Paulo', 'Pune', 'Manila'];
  const rows = Array.from({ length: 200 }, (_, i) => ({
    email: `person${i}@example.com`, first: firsts[i % firsts.length], company: companies[i % companies.length], city: cities[i % cities.length] }));
  const csv = 'Email,First Name,Company,city\n' + rows.map((r) => [r.email, r.first, r.company, r.city].join(',')).join('\n');
  return { rows, csv };
}

check('SIMULATION, 200 people over two senders on a moving clock: every email is filled in to the last person, none leave in a burst, caps and hours hold, and it finishes', () => {
  const t0 = Date.parse('2026-12-14T03:35:00Z'); // Monday 09:05 in India
  const people = twoHundredPeople_();
  const w = simWorld_(people, t0);
  const r = w.app.call('startAutoCampaign', { name: 'Sim 200', subject: 'A note for {{firstName}} at {{company}}', preheader: 'About {{city}}',
    bodySource: '<p>Hi {{firstName}},</p><p>How is {{company}} finding {{city}}?</p><p>Not relevant? Write to {{unsubscribe}}.</p>',
    senderPool: w.senders, listId: w.list.id, tzMode: 'sender' });
  if (!r.started || r.added !== 200) throw new Error('did not start with all 200: ' + JSON.stringify(r).slice(0, 400));
  const camp = () => w.app.rows('Campaigns')[0];
  const STEP = 5 * 60000;
  let released = false, steps = 0;
  for (let ms = t0; camp().status !== 'completed'; ms += STEP) {
    if (++steps > 12 * 24 * 30) throw new Error('not finished after 30 simulated days; status ' + camp().status + ', note: ' + camp().auto_note + ', sent ' + w.sends.length);
    w.setNow(ms);
    w.agentTick();
    w.app.call('advanceCampaign_', camp(), new Date(ms), false);
    // With no bounce detection and an unchecked list the tool refuses to release on a guess: a person presses the button.
    if (!released && /Needs a person/.test(camp().auto_note || '')) { w.app.call('releaseCanary', camp().id); released = true; }
    if (['paused', 'halted'].includes(camp().status)) throw new Error('the campaign stopped itself: ' + camp().auto_note);
  }
  // 1. everyone got exactly one email
  if (w.sends.length !== 200) throw new Error(w.sends.length + ' emails went out for 200 people');
  if (new Set(w.sends.map((s) => s.email)).size !== 200) throw new Error('somebody was emailed twice');
  // 2. filled in properly, to the last person: their own name, company and city, correctly escaped, no tag left over
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  people.rows.forEach((p, i) => {
    const s = w.sends.find((x) => x.email === p.email);
    const company = p.company.replace(/^"|"$/g, '');
    if (/\{\{|\}\}|undefined|null/.test(s.html + s.subject)) throw new Error('person ' + i + ' got an unfilled tag: ' + s.subject + ' / ' + s.html.slice(0, 200));
    if (s.subject !== 'A note for ' + p.first + ' at ' + company) throw new Error('person ' + i + ' subject wrong: ' + s.subject);
    if (!s.html.includes('Hi ' + esc(p.first) + ',') || !s.html.includes('How is ' + esc(company) + ' finding ' + esc(p.city) + '?')) throw new Error('person ' + i + ' body wrong: ' + s.html.slice(0, 300));
  });
  // 3. no burst, the daily cap, and office hours on weekdays
  let minGap = Infinity, maxPerDay = 0;
  w.senders.forEach((sender) => {
    const mine = w.sends.filter((s) => s.sender === sender).sort((a, b) => a.at - b.at);
    for (let i = 1; i < mine.length; i++) minGap = Math.min(minGap, (mine[i].at - mine[i - 1].at) / 60000);
    const perDay = {};
    mine.forEach((s) => { const d = w.ist(s.at).day; perDay[d] = (perDay[d] || 0) + 1; });
    maxPerDay = Math.max(maxPerDay, ...Object.values(perDay));
  });
  if (minGap < 4) throw new Error('two emails from one sender left ' + minGap + ' minutes apart');
  if (maxPerDay > 20) throw new Error('a sender sent ' + maxPerDay + ' in one day (the cap is 20)');
  const outside = w.sends.filter((s) => !w.inWindow(s.at));
  if (outside.length) throw new Error(outside.length + ' emails left outside 9-5 on a weekday');
  // 4. the results list and the download have all 200
  const res = w.app.call('campaignResults', camp().id);
  if (res.rows.length !== 200 || res.totals.sent !== 200 || res.rows.some((x) => !x.sent)) throw new Error('results do not show all 200 as sent');
  if (w.app.call('exportCampaignCsv', camp().id).rowCount !== 200) throw new Error('the download does not have all 200');
  const days = new Set(w.sends.map((s) => w.ist(s.at).day)).size;
  console.log(`      simulated: 200 people, 2 senders, ${days} working days, closest two emails from one sender ${Math.round(minGap)} min apart, most in a day per sender ${maxPerDay}`);
});

check('a backlog never leaves as a burst: a sender whose app was off all morning sends one email per check-in when it comes back', () => {
  const t0 = Date.parse('2026-12-14T03:35:00Z');
  const people = twoHundredPeople_();
  const w = simWorld_(people, t0);
  w.app.call('startAutoCampaign', { name: 'Backlog', subject: 'Hi {{firstName}}', preheader: 'p', skipChecks: true,
    bodySource: '<p>Hi {{firstName}}</p><p>{{unsubscribe}}</p>', senderPool: w.senders, listId: w.list.id, tzMode: 'sender' });
  w.app.call('advanceCampaign_', w.app.rows('Campaigns')[0], new Date(t0), false); // scheduled; nobody's app runs until 14:00
  const back = Date.parse('2026-12-14T08:30:00Z'); // 14:00 in India: hours of mail are overdue
  const overdue = w.app.rows('Queue').filter((q) => new Date(q.due_at_utc).getTime() <= back).length;
  if (overdue < 10) throw new Error('the scenario needs a backlog; only ' + overdue + ' were overdue');
  for (let i = 0; i < 6; i++) { w.setNow(back + i * 5 * 60000); w.agentTick(); } // half an hour of check-ins
  const perSender = w.senders.map((s) => w.sends.filter((x) => x.sender === s).length);
  if (perSender.some((n) => n > 6)) throw new Error('a backlog of ' + overdue + ' left as a burst: ' + perSender.join(' and ') + ' emails in 30 minutes');
  if (perSender.some((n) => n < 5)) throw new Error('the backlog is not draining: ' + perSender.join(' and ') + ' in 30 minutes');
});

check('a blank cell is caught before Send, not on the day that person\'s email fails: the Checks step and the launch both name who and what', () => {
  const people = twoHundredPeople_();
  const lines = people.csv.split('\n');
  lines[151] = 'person150@example.com,Meera,,Pune'; // row 150: no company
  const w = simWorld_({ rows: people.rows, csv: lines.join('\n') }, Date.parse('2026-12-14T03:35:00Z'));
  const input = { name: 'Gap', subject: 'A note for {{firstName}} at {{company}}', preheader: 'p',
    bodySource: '<p>Hi {{firstName}}</p><p>{{unsubscribe}}</p>', bodyMode: 'html', senderPool: w.senders, listId: w.list.id, tzMode: 'sender' };
  const review = w.app.call('reviewDraft', input);
  const line = review.checks.find((c) => c.id === 'merge_values_for_everyone');
  if (!line || line.level !== 'block' || !/1 of 200/.test(line.text) || !/company/.test(line.text) || !/person150@example\.com/.test(line.text)) throw new Error('the Checks step did not name the gap: ' + JSON.stringify(line));
  const r = w.app.call('startAutoCampaign', input);
  if (r.started) throw new Error('a campaign started although one person has no company to fill in');
  if (!r.problems.some((p) => p.check === 'merge_values_for_everyone' && /person150@example\.com/.test(p.detail))) throw new Error('the refusal does not say who: ' + JSON.stringify(r.problems));
  if (w.app.rows('Queue').length !== 0) throw new Error('something was queued for a campaign that was refused');
  // a tag the email does not use is nobody's problem
  const ok = w.app.call('reviewDraft', { ...input, subject: 'A note for {{firstName}}' }).checks.find((c) => c.id === 'merge_values_for_everyone');
  if (!ok || ok.level !== 'ok') throw new Error('a blank company blocked an email that never uses it: ' + JSON.stringify(ok));
});

check('address checking is held back: a saved key does nothing, no list is blocked for being unchecked, and nothing is sent to the checking service', () => {
  const w = autoWorld_();
  w.app.state.props.set('REOON_API_KEY', 'a-real-looking-key'); // the key is still saved, as it is live
  let called = 0;
  w.app.sandbox.UrlFetchApp = { fetchAll: (reqs) => { called += reqs.length; return reqs.map(() => ({ getResponseCode: () => 403, getContentText: () => '' })); } };
  if (w.app.eval('REOON_ENABLED') !== false) throw new Error('REOON_ENABLED should be false while the service answers 403');
  const s = w.app.call('listSummary', w.list.id);
  if (s.verificationOn !== false) throw new Error('the list still says checking is on: ' + JSON.stringify(s));
  const r = w.start();
  if (!r.started) throw new Error('an unchecked list was refused although checking is held back: ' + JSON.stringify(r));
  if (called !== 0) throw new Error(called + ' addresses were sent to the checking service');
  // switched back on without a deploy, the old rule returns
  const on = autoWorld_();
  on.app.state.props.set('REOON_API_KEY', 'k'); on.app.state.props.set('REOON_ENABLED', 'true');
  expectErr_(() => on.start(), /Check this list's addresses first/, 'starting on an unchecked list with checking switched back on');
});

check('sending capacity: only an admin can change a sender\'s daily limit, never above 200, and a raised sender is still paced', () => {
  const m = memberWorld_();
  const asha = 'asha@moveinsync.com';
  m.as('mimi@moveinsync.com');
  expectErr_(() => m.app.call('setSenderDailyCap', asha, 150), /Not authorized/, 'a member raising a daily limit');
  m.as(ADMIN_USER);
  [201, 0, -5, 12.5, 'lots'].forEach((bad) => expectErr_(() => m.app.call('setSenderDailyCap', asha, bad), /whole number from 1 to 200/, 'a daily limit of ' + bad));
  expectErr_(() => m.app.call('setSenderDailyCap', 'nobody@moveinsync.com', 50), /No such sender/, 'a limit for someone who is not a sender');
  const set = m.app.call('setSenderDailyCap', asha, 200);
  if (set.capToday !== 200) throw new Error('200 a day was not applied: ' + JSON.stringify(set));
  if (m.app.call('getHealthSnapshot').senders.find((s) => s.email === asha).capToday !== 200) throw new Error('the Health screen does not show the new limit');
  const logged = m.app.rows('Events').filter((e) => JSON.stringify(e.detail || '').includes('set_daily_cap'));
  if (logged.length !== 1 || logged[0].actor !== ADMIN_USER) throw new Error('the change was not written to the audit trail with who made it');
  // blank goes back to the ramp (this sender is fully ramped: 20)
  if (m.app.call('setSenderDailyCap', asha, '').capToday !== 20) throw new Error('clearing the limit did not return to the ramp');
  // pacing: the normal limits get one email per check-in; 200 a day gets three, never the backlog
  const gw = createFakeApps({ project: 'gateway' });
  const now = new Date();
  if (gw.call('pacedHandout_', 0, now, 20) !== 1 || gw.call('pacedHandout_', 0, now, 200) !== 3) throw new Error('hand-out per check-in: 20 a day -> ' + gw.call('pacedHandout_', 0, now, 20) + ', 200 a day -> ' + gw.call('pacedHandout_', 0, now, 200));
  if (gw.call('pacedHandout_', now.getTime() - 60000, now, 200) !== 0) throw new Error('a raised sender was handed mail a minute after its last one');
  // the sender's app does not fire those back to back, and the console offers the control
  if (!/Utilities\.sleep\(25000/.test(readFileSync('agent/Sender.gs', 'utf8'))) throw new Error('the sender app no longer pauses between two emails in one check-in');
  if (!readFileSync('admin/ui/Index.html', 'utf8').includes('data-act="setDailyCap"')) throw new Error('the Health screen has no "change daily limit" control');
});

check('SIMULATION at the raised limit: 400 emails over two senders at 200 a day each finish within two working days, never more than three per check-in', () => {
  const t0 = Date.parse('2026-12-14T03:35:00Z'); // Monday 09:05 in India
  const people = twoHundredPeople_();
  const more = { rows: people.rows, csv: people.csv + '\n' + people.rows.map((r, i) => [`extra${i}@example.com`, r.first, r.company, r.city].join(',')).join('\n') };
  const w = simWorld_(more, t0);
  w.senders.forEach((s) => w.app.call('setSenderDailyCap', s, 200));
  const r = w.app.call('startAutoCampaign', { name: 'Big day', subject: 'Hi {{firstName}}', preheader: 'p', skipChecks: true,
    bodySource: '<p>Hi {{firstName}} at {{company}}</p><p>{{unsubscribe}}</p>', senderPool: w.senders, listId: w.list.id, tzMode: 'sender' });
  if (!r.started || r.added !== 400) throw new Error('did not start with 400: ' + JSON.stringify(r).slice(0, 300));
  const camp = () => w.app.rows('Campaigns')[0];
  const perTick = [];
  for (let ms = t0, steps = 0; camp().status !== 'completed'; ms += 5 * 60000) {
    if (++steps > 12 * 24 * 5) throw new Error('not finished after 5 simulated days; sent ' + w.sends.length);
    w.setNow(ms);
    const before = w.sends.length;
    w.agentTick();
    perTick.push(w.sends.length - before);
    w.app.call('advanceCampaign_', camp(), new Date(ms), false);
  }
  if (w.sends.length !== 400 || new Set(w.sends.map((s) => s.email)).size !== 400) throw new Error(w.sends.length + ' emails for 400 people');
  if (Math.max(...perTick) > 6) throw new Error('a check-in round sent ' + Math.max(...perTick) + ' emails across two senders (three each is the most)');
  const days = [...new Set(w.sends.map((s) => w.ist(s.at).day))];
  const worst = Math.max(...w.senders.map((s) => Math.max(...days.map((d) => w.sends.filter((x) => x.sender === s && w.ist(x.at).day === d).length))));
  if (worst > 200) throw new Error('a sender sent ' + worst + ' in a day (the limit is 200)');
  if (days.length > 2) throw new Error('400 at 200 a day each took ' + days.length + ' working days');
  if (w.sends.some((s) => !w.inWindow(s.at))) throw new Error('mail left outside 9-5 on a weekday');
  console.log(`      simulated: 400 people, 2 senders at 200 a day, ${days.length} working day(s), most in a day per sender ${worst}, most per check-in per sender ${Math.max(...perTick) / 2}`);
});

// ---- attachments -----------------------------------------------------------------------------------------------
const PDF_BYTES_ = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from(Array.from({ length: 120000 }, (_, i) => (i * 31 + 7) % 256))]);
const pdf_ = (name = 'Commute brochure.pdf') => ({ name, base64: PDF_BYTES_.toString('base64') });

check('attachment: only safe kinds of file, up to 2 MB, and a refusal leaves no half-made campaign behind', () => {
  const w = autoWorld_();
  const big = { name: 'deck.pdf', base64: Buffer.alloc(2 * 1024 * 1024 + 1, 1).toString('base64') };
  [[{ name: 'setup.exe', base64: 'TVqQ' }, /can't be attached/, 'a program'],
    [{ name: 'macro.docm', base64: 'TVqQ' }, /can't be attached/, 'a macro document'],
    [{ name: 'page.html', base64: 'PGI+' }, /can't be attached/, 'a web page'],
    [{ name: 'noext', base64: 'TVqQ' }, /can't be attached/, 'a file with no ending'],
    [{ name: 'a.pdf', base64: '' }, /is empty/, 'an empty file'],
    [{ name: 'a.pdf', base64: 'not base64 !!' }, /did not upload properly/, 'a damaged upload'],
    [big, /most that can be attached is 2 MB/, 'a file over 2 MB'],
  ].forEach(([att, re, what]) => expectErr_(() => w.start({ attachment: att }), re, 'attaching ' + what));
  if (w.app.rows('Campaigns').length !== 0) throw new Error('a refused attachment left a campaign behind');
  // names are cleaned: no folder path, no quotes, no line breaks that could smuggle a mail header
  const clean = w.app.call('attachmentCleanName_', 'C:\\evil\\"x"\r\nBcc: a@b.c.pdf');
  if (/[\r\n"\\/]/.test(clean) || !/\.pdf$/.test(clean)) throw new Error('name not cleaned: ' + JSON.stringify(clean));
  // the type comes from our own list, never from what the browser said
  if (w.app.call('attachmentMimeType_', 'Q3.XLSX') !== 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') throw new Error('xlsx type');
});

check('attachment: saved with the campaign in cell-sized pieces, shown to the approving sender, and handed only to a sender on that campaign', () => {
  const tables = new Map();
  const senders = [ADMIN_USER, 'asha@moveinsync.com'];
  const app = createFakeApps({ user: senders[0], tables });
  const gw = createFakeApps({ project: 'gateway', tables });
  app.bootstrap();
  [...senders, 'outsider@moveinsync.com'].forEach((email, i) => {
    app.insert('Senders', [{ email, display_name: 'S' + i, status: 'active', ramp_start_date: new Date(Date.now() - 30 * 864e5), timezone: 'Asia/Kolkata',
      last_heartbeat: new Date(), sends_expire_at: '', capabilities: { signals: false }, secret_hash: gw.call('sha256Hex_', 'k') }]);
    app.insert('Delegations', [{ id: 'dg' + i, requested_by: senders[0], delegator_email: email, status: 'approved', approval_mode: 'per_campaign', days_requested: 14, days_approved: 14 }]);
  });
  const list = app.call('createListFromCsv', 'L', 'Email,First Name\n' + Array.from({ length: 6 }, (_, i) => `p${i}@example.com,P${i}`).join('\n'), 'l.csv');
  const input = { name: 'With a file', subject: 'Hi {{firstName}}', preheader: 'p', bodySource: AUTO_BODY, senderPool: senders, listId: list.id, tzMode: 'sender', attachment: pdf_() };
  const r = app.call('startAutoCampaign', input);
  if (!r.started) throw new Error('did not start: ' + JSON.stringify(r).slice(0, 300));
  const camp = app.rows('Campaigns')[0];
  if (camp.attachment_name !== 'Commute brochure.pdf' || Number(camp.attachment_bytes) !== PDF_BYTES_.length) throw new Error('the campaign row does not record the file: ' + camp.attachment_name + ' / ' + camp.attachment_bytes);
  const pieces = app.rows('Attachments');
  if (pieces.length < 3) throw new Error('a 120 KB file should take several pieces, got ' + pieces.length);
  if (pieces.some((p) => String(p.chunk).length > 50000 || !String(p.chunk).startsWith('b64:'))) throw new Error('a piece is too big for a cell, or could be read by the Sheet as a formula');
  // the Checks step says it is there, without being sent the file
  const review = app.call('reviewDraft', { ...input, attachment: { name: 'Commute brochure.pdf', sizeBytes: PDF_BYTES_.length } });
  const line = review.checks.find((i) => i.id === 'attachment');
  if (!line || line.level !== 'warn' || !/goes with every email/.test(line.text)) throw new Error('the Checks step does not mention the file: ' + JSON.stringify(line));
  const badReview = app.call('reviewDraft', { ...input, attachment: { name: 'x.exe', sizeBytes: 10 } }).checks.find((i) => i.id === 'attachment');
  if (!badReview || badReview.level !== 'block') throw new Error('the Checks step let an .exe through');
  // the sender who must approve sees the file's name and size
  const pending = gw.call('pendingCampaignsForSender', 'asha@moveinsync.com', 'k').campaigns[0];
  if (!pending || !pending.attachment || pending.attachment.name !== 'Commute brochure.pdf' || !/KB/.test(pending.attachment.sizeLabel)) throw new Error('the approving sender is not shown the file: ' + JSON.stringify(pending && pending.attachment));
  if (!readFileSync('agent/ui/Dashboard.html', 'utf8').includes('c.attachment.name')) throw new Error('the sender\'s approval page does not show the attached file');
  // and the console's campaign page
  if (app.call('listAutoCampaigns')[0].attachment.name !== 'Commute brochure.pdf') throw new Error('the campaign page is not told about the file');
  // handing it out: not before the sender has mail on the campaign, never to a sender who is not on it, never on a bad secret
  expectErr_(() => gw.call('fetchAttachment', 'asha@moveinsync.com', 'k', camp.id), /no mail queued/, 'fetching before anything is queued');
  app.insert('Queue', [{ id: 'q-asha', campaign_id: camp.id, recipient_id: 'r1', sender_email: 'asha@moveinsync.com', status: 'pending', due_at_utc: new Date() }]);
  expectErr_(() => gw.call('fetchAttachment', 'outsider@moveinsync.com', 'k', camp.id), /no mail queued/, 'a sender who is not on the campaign');
  expectErr_(() => gw.call('fetchAttachment', 'asha@moveinsync.com', 'wrong', camp.id), /Bad secret/, 'a wrong secret');
  const got = gw.call('fetchAttachment', 'asha@moveinsync.com', 'k', camp.id);
  if (got.name !== 'Commute brochure.pdf' || got.mimeType !== 'application/pdf' || !Buffer.from(got.base64, 'base64').equals(PDF_BYTES_)) throw new Error('the file came back different from what was uploaded');
  if (!/fetchAttachment: fetchAttachment/.test(readFileSync('gateway/Code.gs', 'utf8'))) throw new Error('fetchAttachment is not reachable from the sender app (missing from AGENT_API_ACTIONS)');
  // a missing piece is an error, not half a file
  const victim = pieces[1];
  const rawRows = tables.get('Attachments');
  rawRows.splice(rawRows.findIndex((row) => row[0] === victim.id), 1);
  let half = ''; try { gw.call('fetchAttachment', 'asha@moveinsync.com', 'k', camp.id); } catch (e) { half = e.message; }
  if (!/incomplete/.test(half)) throw new Error('a file with a piece missing was handed out: ' + half);
  // a campaign without a file is untouched
  const plain = app.call('startAutoCampaign', { ...input, name: 'No file', attachment: null });
  const plainCamp = app.rows('Campaigns').find((c) => c.id === plain.campaignId);
  if (plainCamp.attachment_name) throw new Error('a campaign with no file was given one');
});

check('attachment: the email that leaves carries the file intact beside the text and HTML, and a plain email is unchanged', () => {
  const ctx = loadSharedMime_();
  const base64Fn = (s) => Buffer.from(s, 'utf8').toString('base64');
  let n = 0; const uuidFn = () => `0000000${++n}-1234-1234-1234-123456789012`;
  const base = { fromDisplayName: 'Jane Exec', fromEmail: 'jane@moveinsync.com', toEmail: 'prospect@acme.com', replyTo: 'jane+o@moveinsync.com',
    subject: 'Quick question', html: '<p>Hi there</p>', text: 'Hi there' };
  const plain = ctx.buildMimeMessage_(base, base64Fn, () => '12345678-1234-1234-1234-123456789012');
  if (/multipart\/mixed|Content-Disposition/.test(plain)) throw new Error('an email with no file gained an attachment envelope');
  if (!/^Content-Type: multipart\/alternative; boundary="mis_outreach_12345678123412341234123456789012"\r$/m.test(plain)) throw new Error('the plain email\'s structure changed');
  const raw = ctx.buildMimeMessage_({ ...base, attachment: { name: 'Commute brochure.pdf', mimeType: 'application/pdf', base64: PDF_BYTES_.toString('base64') } }, base64Fn, uuidFn);
  if (!ctx.mimeHasBothParts_(raw)) throw new Error('the text or HTML part was lost when a file was added');
  if (!ctx.mimeHasAttachment_(raw, 'Commute brochure.pdf')) throw new Error('no file part');
  const outer = raw.match(/Content-Type: multipart\/mixed; boundary="([^"]+)"/)[1];
  const parts = raw.split('--' + outer);
  if (parts.length !== 4 || !parts[3].startsWith('--')) throw new Error('the outer envelope is not: body, file, close (' + parts.length + ' parts)');
  if (!/multipart\/alternative/.test(parts[1]) || /multipart\/alternative/.test(parts[2])) throw new Error('the text/HTML pair is not the first part');
  const [head, ...bodyLines] = parts[2].split('\r\n\r\n');
  if (!/Content-Type: application\/pdf; name="Commute brochure.pdf"/.test(head) || !/Content-Transfer-Encoding: base64/.test(head)) throw new Error('file part headers: ' + head);
  const body = bodyLines.join('\r\n\r\n').trim().split('\r\n');
  if (body.some((l) => l.length > 76)) throw new Error('a line of the file is longer than 76 characters');
  if (!Buffer.from(body.join(''), 'base64').equals(PDF_BYTES_)) throw new Error('the file in the email is not the file that was attached');
  // a hostile name cannot add a header; an accented name is encoded
  const evil = ctx.buildMimeMessage_({ ...base, attachment: { name: 'a.pdf"\r\nBcc: victim@example.com', mimeType: 'application/pdf', base64: 'JVBERg==' } }, base64Fn, uuidFn);
  if (/^Bcc:/m.test(evil)) throw new Error('a file name injected a Bcc header');
  const accented = ctx.buildMimeMessage_({ ...base, attachment: { name: 'Présentation.pdf', mimeType: 'application/pdf', base64: 'JVBERg==' } }, base64Fn, uuidFn);
  if (!/filename="=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?="/.test(accented)) throw new Error('an accented file name was not encoded');
  // the sender's app: fetches the file, refuses to send without it, and both ways of sending attach it
  const sender = readFileSync('agent/Sender.gs', 'utf8');
  if (!/attachment: attachmentForJob_\(email, secret, job\)/.test(sender) || !/callCentral_\('fetchAttachment'/.test(sender)) throw new Error('the sender app does not fetch the campaign\'s file');
  if (!/Could not fetch the attachment/.test(sender)) throw new Error('the sender app would send without the file if the fetch came back empty');
  if (!/mimeHasAttachment_\(raw, opts\.attachment\.name\)/.test(readFileSync('agent/GmailApi.gs', 'utf8'))) throw new Error('the Gmail path does not check the file made it into the message');
  if (!/message\.attachments = \[Utilities\.newBlob\(Utilities\.base64Decode\(opts\.attachment\.base64\)/.test(readFileSync('agent/Transport.gs', 'utf8'))) throw new Error('the fallback way of sending drops the file');
});

check('attachment: the sender app fetches the file once per check-in, and never sends when it cannot get it', () => {
  const src = readFileSync('agent/Sender.gs', 'utf8');
  const fnSrc = src.slice(src.indexOf('const ATTACHMENTS_THIS_RUN_'), src.indexOf('function processJob_'));
  const calls = [];
  const make = (reply) => new Function('callCentral_', fnSrc + '; return attachmentForJob_;')((action, args) => { calls.push(action + ':' + args[2]); return reply(args[2]); });
  const file = { name: 'b.pdf', mimeType: 'application/pdf', base64: 'JVBERg==' };
  const ok = make(() => file);
  if (ok('s@x', 'k', { campaign: { id: 'c1' } }) !== null || calls.length) throw new Error('a campaign with no file caused a fetch');
  const job = { campaign: { id: 'c1', attachment_name: 'b.pdf' } };
  if (ok('s@x', 'k', job) !== file || ok('s@x', 'k', job) !== file || ok('s@x', 'k', job) !== file) throw new Error('the file was not returned');
  if (calls.length !== 1) throw new Error('three emails of one campaign fetched the file ' + calls.length + ' times');
  [() => null, () => ({ name: 'b.pdf', base64: '' }), () => ({ name: 'other.pdf', base64: 'JVBERg==' })].forEach((reply, i) => {
    let threw = false; try { make(reply)('s@x', 'k', job); } catch (e) { threw = /Could not fetch the attachment/.test(e.message); }
    if (!threw) throw new Error('case ' + i + ': the email would have gone without its file');
  });
});

check('attachment: the Send screen offers a file, sends it once, and tells the Checks step only its name and size', () => {
  const ui = readFileSync('admin/ui/NewCampaign.html', 'utf8');
  if (!ui.includes('id="ncAttach"') || !ui.includes('readAsDataURL')) throw new Error('no file picker on the message step');
  if (!/api\('reviewDraft', input\(true\)\)/.test(ui)) throw new Error('the Checks step is sent the whole file');
  if (!/api\('startAutoCampaign', input\(\)\)/.test(ui)) throw new Error('Send no longer sends the file');
  if (!ui.includes('Attached: <strong>')) throw new Error('the last step does not say a file is attached');
  if (!readFileSync('admin/ui/Campaigns.html', 'utf8').includes('a.attachment.name')) throw new Error('the campaign page does not show the attached file');
});

// Sheet rows are read and written by column POSITION (readRows_, appendRow_, updateRowAt_), so a
// column inserted in the middle of a table makes every row written before that release read from
// the wrong columns. 0.24.0 did exactly that to Campaigns and a live send failed. New columns and
// new tabs go at the END; test/schema-columns.json is the order the live Sheet already has.
function schemaOrderProblems_(live, schema) {
  const out = [];
  Object.keys(live).forEach((tab) => {
    const now = schema[tab];
    if (!now) { out.push(tab + ': the tab was removed or renamed'); return; }
    const at = live[tab].findIndex((col, i) => now[i] !== col);
    if (at !== -1) {
      out.push(tab + ': column ' + (at + 1) + ' is "' + now[at] + '" but the live Sheet has "' + live[tab][at] + '" there. ' +
        'Rows already in the Sheet would be read from the wrong columns. Put new columns at the END of the table');
    } else if (now.length > live[tab].length) {
      out.push(tab + ': new column(s) ' + now.slice(live[tab].length).join(', ') + ' are at the end, which is right. ' +
        'Add them to the end of ' + tab + ' in test/schema-columns.json');
    }
  });
  Object.keys(schema).filter((tab) => !live[tab]).forEach((tab) => out.push(tab + ': new tab. Add it to test/schema-columns.json'));
  return out;
}

check('schema: a release only adds columns at the end of a table, never in the middle', () => {
  const live = JSON.parse(readFileSync('test/schema-columns.json', 'utf8'));
  const schema = JSON.parse(createFakeApps({}).eval('JSON.stringify(SCHEMA)'));
  const problems = schemaOrderProblems_(live, schema);
  if (problems.length) throw new Error(problems.join(' | '));

  // The check itself: what 0.24.0 did (a column before attachment_name) must be caught, and so must
  // a removed column and a swap; a column added at the end must only ask for the snapshot update.
  const copy = () => JSON.parse(JSON.stringify(live));
  const cases = {
    'a column inserted in the middle': (s) => s.Campaigns.splice(s.Campaigns.indexOf('attachment_name'), 0, 'new_thing'),
    'a removed column': (s) => s.Campaigns.splice(3, 1),
    'two columns swapped': (s) => { const c = s.Queue; const t = c[1]; c[1] = c[2]; c[2] = t; },
    'a removed tab': (s) => { delete s.Attachments; },
  };
  Object.keys(cases).forEach((name) => {
    const s = copy(); cases[name](s);
    const found = schemaOrderProblems_(live, s);
    if (!found.length || /which is right/.test(found[0])) throw new Error(name + ' was not caught');
  });
  const appended = copy(); appended.Campaigns.push('new_thing');
  const msg = schemaOrderProblems_(live, appended);
  if (msg.length !== 1 || !/which is right/.test(msg[0])) throw new Error('a column added at the end was treated as a mistake');
});

check('sending hours: a campaign carries its own, only an admin sets them, and the sender app obeys them', () => {
  const app = createFakeApps({});
  const win = (text) => JSON.stringify(app.call('campaignSendWindow_', { send_window: text }));
  if (win('10:00-21:00') !== '{"startHour":10,"endHour":21}') throw new Error('10:00-21:00 read as ' + win('10:00-21:00'));
  ['', 'whenever', '17:00-9:00', '9:00-25:00', '9:30-17:00'].forEach((bad) => {
    if (win(bad) !== '{"startHour":9,"endHour":17}') throw new Error('"' + bad + '" did not fall back to the standard hours: ' + win(bad));
  });
  if (app.call('normalizeSendWindow_', { startHour: 8, endHour: 22 }) !== '8:00-22:00') throw new Error('8 to 22 was not kept');
  if (app.call('normalizeSendWindow_', '') !== '9:00-17:00') throw new Error('nothing chosen is not the standard hours');
  [{ startHour: 17, endHour: 9 }, { startHour: 9, endHour: 9 }, { startHour: -1, endHour: 5 }, { startHour: 9.5, endHour: 17 }].forEach((bad) => {
    let threw = false; try { app.call('normalizeSendWindow_', bad); } catch (e) { threw = /Sending hours/.test(e.message); }
    if (!threw) throw new Error('accepted ' + JSON.stringify(bad));
  });
  // who may set them, and where they are used
  const camp = readFileSync('admin/Campaign.gs', 'utf8');
  if (!camp.includes("normalizeSendWindow_(roleOf_(admin) === 'admin' ? input.sendWindow : '')")) throw new Error('a member can set sending hours');
  if (!/sendWindow: ''/.test(readFileSync('admin/AutoCampaign.gs', 'utf8'))) throw new Error("a member's hours are not reset before the campaign is made");
  if (!readFileSync('agent/Sender.gs', 'utf8').includes('campaignSendWindow_(job.campaign)')) throw new Error("the sender app still checks 9-5, not the campaign's hours");
  const sched = readFileSync('admin/Schedule.gs', 'utf8');
  if (/SEND_WINDOW/.test(sched) || !sched.includes('campaignSendWindow_(campaign)')) throw new Error("scheduling ignores the campaign's hours");
  const ui = readFileSync('admin/ui/NewCampaign.html', 'utf8');
  if (!ui.includes('id="ncWinFrom"') || !ui.includes('id="ncWinTo"') || !ui.includes('sendWindow: customHours()')) throw new Error('the campaign form has no sending hours');
});

check('pace: "minutes between emails" is really the gap, one email at a time, and blank keeps the 4-minute floor', () => {
  const gw = createFakeApps({ project: 'gateway' });
  const now = new Date();
  const ago = (sec) => now.getTime() - sec * 1000;
  const h = (last, cap, interval) => gw.call('pacedHandout_', last, now, cap, interval);
  if (h(ago(60), 20, 2) !== 0) throw new Error('a 2-minute campaign was handed an email 1 minute after the last');
  if (h(ago(100), 20, 2) !== 1 || h(ago(125), 20, 2) !== 1) throw new Error('a 2-minute campaign was not handed an email after 2 minutes');
  if (h(0, 200, 2) !== 1 || h(ago(600), 200, 1) !== 1) throw new Error('a campaign with its own pace was handed more than one email at once');
  if (h(ago(200), 20, 10) !== 0 || h(ago(575), 20, 10) !== 1) throw new Error('a 10-minute campaign is not paced at 10 minutes');
  // nothing typed: unchanged
  if (h(ago(120), 20, '') !== 0 || h(ago(120), 20) !== 0 || h(ago(241), 20, '') !== 1) throw new Error('the 4-minute floor changed for campaigns with no interval');
  if (!readFileSync('gateway/AgentApi.gs', 'utf8').includes('nextCampaign ? nextCampaign.interval_minutes')) throw new Error("the check-in does not use the campaign's interval");
});

check('Gmail send keeps · × • – ’ and non-breaking spaces (no "?" in subject or body)', () => {
  // Utilities.base64Encode(string) with no charset turns every non-ASCII character into "?" — the fake does the same.
  const sent = [];
  const ctx = {
    Utilities: {
      base64Encode: (s, cs) => Buffer.from(typeof s === 'string' && cs !== 'UTF_8' ? s.replace(/[^\x00-\x7f]/g, '?') : s, 'utf8').toString('base64'),
      base64EncodeWebSafe: (b) => Buffer.from(b).toString('base64url'),
      newBlob: (s) => ({ getBytes: () => Buffer.from(s, 'utf8') }),
      getUuid: () => '12345678-1234-1234-1234-123456789012',
      Charset: { UTF_8: 'UTF_8' },
    },
    ScriptApp: { getOAuthToken: () => 't' },
    UrlFetchApp: { fetch: (_u, o) => { sent.push(JSON.parse(o.payload)); return { getResponseCode: () => 200, getContentText: () => '{"id":"m1"}' }; } },
  };
  vm.createContext(ctx);
  vm.runInContext(readFileSync('shared/Mime.gs', 'utf8') + '\n' + readFileSync('agent/GmailApi.gs', 'utf8'), ctx);
  const subject = 'MoveInSync’s year-end upgrade, 19 Dec – 3 Jan';
  const html = '<p>BRIEFING · DECEMBER</p><p>4×</p><p>• Scope</p>';
  ctx.sendMail_({ fromDisplayName: 'A', fromEmail: 'a@moveinsync.com', toEmail: 'b@example.com', replyTo: 'a@moveinsync.com', subject, html, text: 'BRIEFING · 4× • Scope' });
  const raw = Buffer.from(sent[0].raw, 'base64url').toString('utf8');
  const enc = /^Subject: =\?UTF-8\?B\?([^?]+)\?=/m.exec(raw);
  if (!enc || Buffer.from(enc[1], 'base64').toString('utf8') !== subject) throw new Error('subject lost its characters: ' + (enc ? Buffer.from(enc[1], 'base64').toString('utf8') : 'not encoded'));
  const parts = raw.split(/\r\n\r\n/).map((p) => p.split('\r\n')[0]).filter((l) => /^[A-Za-z0-9+/=]{8,}$/.test(l)).map((l) => Buffer.from(l, 'base64').toString('utf8'));
  if (!parts.includes(html)) throw new Error('the HTML part lost its characters');
  if (!parts.some((p) => p.includes('·') && p.includes('×') && !p.includes('<'))) throw new Error('the text part lost its characters');
});

// ───────────── pixel rotation, first-mail option and guardrails (0.26.0) ─────────────

const pixelCtx_ = (extra) => {
  const ctx = vm.createContext({ Utilities: { getUuid: () => 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' } });
  ['shared/Config.gs', 'shared/Tracking.gs', 'shared/PixelGuard.gs'].forEach((f) => vm.runInContext(readFileSync(f, 'utf8'), ctx));
  if (extra) vm.runInContext(extra, ctx);
  return ctx;
};
const { createHash } = await import('node:crypto');
const randomHexId_ = (i) => createHash('md5').update('px' + i).digest('hex');

check('pixel rotation: every mail gets its own address and tag, every one is a shape the relay answers, and it can be turned off', async () => {
  process.env.RELAY_NO_LISTEN = '1';
  const { PATH_ID } = await import('../tracking-relay/server.mjs');
  const ctx = pixelCtx_();
  const base = 'https://links.moveinsync.com/o.gif';
  const srcs = new Set(), shapes = new Set(), tags = new Set();
  for (let i = 0; i < 300; i++) {
    const id = randomHexId_(i);
    const html = vm.runInContext(`applyTracking_('<body>hi</body>', '${id}', 'https://gw.example/exec', { trackOpens: true, trackClicks: false, pixelBaseUrl: '${base}' })`, ctx);
    const imgs = html.match(/<img\b[^>]*>/gi) || [];
    if (imgs.length !== 1) throw new Error(imgs.length + ' images in one mail');
    const src = (imgs[0].match(/src="([^"]+)"/) || [])[1] || '';
    if (!src.startsWith('https://links.moveinsync.com/')) throw new Error('left our host: ' + src);
    const path = new URL(src).pathname;
    const m = PATH_ID.exec(path);
    if (!m || m[1] !== id) throw new Error('the relay would not answer (or would read the wrong id from) ' + src);
    if (/[?&]px=/.test(src)) throw new Error('a rotated address still carries ?px=');
    if (!/\balt=""/.test(imgs[0])) throw new Error('the pixel lost alt=""');
    if (/display:\s*none|visibility:\s*hidden/i.test(imgs[0])) throw new Error('a hidden pixel is never loaded by some clients');
    srcs.add(src); shapes.add(path.replace(id, 'ID')); tags.add(imgs[0].replace(src, 'SRC'));
  }
  if (srcs.size !== 300) throw new Error('two mails shared one pixel address');
  if (shapes.size < 30) throw new Error('only ' + shapes.size + ' address shapes in 300 mails');
  if (tags.size < 50) throw new Error('only ' + tags.size + ' different tags in 300 mails');
  // The same send always renders the same pixel, so the console's preview is the mail that goes out.
  const one = `applyTracking_('<body>x</body>', '${randomHexId_(1)}', 'g', { trackOpens: true, trackClicks: false, pixelBaseUrl: '${base}' })`;
  if (vm.runInContext(one, ctx) !== vm.runInContext(one, ctx)) throw new Error('the pixel is not stable for one send');
  // PIXEL_ROTATE is a const, so rebuild the context with it off.
  const cfgOff = readFileSync('shared/Config.gs', 'utf8').replace('const PIXEL_ROTATE = true;', 'const PIXEL_ROTATE = false;');
  if (cfgOff === readFileSync('shared/Config.gs', 'utf8')) throw new Error('could not find the PIXEL_ROTATE line');
  const ctxOff = vm.createContext({ Utilities: { getUuid: () => 'a' } });
  vm.runInContext(cfgOff, ctxOff); vm.runInContext(readFileSync('shared/Tracking.gs', 'utf8'), ctxOff);
  const plain = vm.runInContext(one, ctxOff);
  if (!plain.includes(`${base}?px=${randomHexId_(1)}`)) throw new Error('PIXEL_ROTATE = false does not bring back the old address');
});

check('pixel relay: rotated addresses serve rotating real images of the right type, relay the id, and the old address still works', async () => {
  process.env.RELAY_NO_LISTEN = '1';
  const { createRelay, IMAGES } = await import('../tracking-relay/server.mjs');
  const http = await import('node:http');
  const forwarded = [];
  const server = createRelay({ gatewayUrl: 'https://gw.example/exec', fetchImpl: async (u) => { forwarded.push(String(u)); return { ok: true }; } });
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  const get = (path, method = 'GET') => new Promise((res, rej) => {
    const rq = http.request({ port, path, method }, (r) => { const parts = []; r.on('data', (d) => parts.push(d)); r.on('end', () => res({ status: r.statusCode, type: r.headers['content-type'], body: Buffer.concat(parts) })); });
    rq.on('error', rej); rq.end();
  });
  const settle = () => new Promise((r) => setTimeout(r, 30));
  try {
    for (const t of ['gif', 'png']) {
      if (IMAGES[t].length < 10) throw new Error('too few ' + t + ' images to rotate');
      if (new Set(IMAGES[t].map((b) => b.toString('hex'))).size !== IMAGES[t].length) throw new Error('two ' + t + ' images are identical');
    }
    if (!IMAGES.png.every((b) => b.subarray(1, 4).toString() === 'PNG')) throw new Error('a PNG is not a PNG');
    if (!IMAGES.gif.every((b) => b.subarray(0, 6).toString() === 'GIF89a' && b[b.length - 1] === 0x3b)) throw new Error('a GIF is not a GIF');
    const cases = [['/i/ID.gif', 'image/gif', 'GIF'], ['/a/ID.png', 'image/png', 'PNG'], ['/s/ID/logo.gif', 'image/gif', 'GIF'],
      ['/m/ID/spacer.png', 'image/png', 'PNG'], ['/pixel/c/ID.png', 'image/png', 'PNG']];
    for (let i = 0; i < cases.length; i++) {
      const [shape, type, magic] = cases[i];
      const id = randomHexId_(1000 + i);
      const r = await get(shape.replace('ID', id));
      if (r.status !== 200 || r.type !== type || !r.body.toString('latin1').includes(magic)) throw new Error(shape + ' answered ' + r.status + ' ' + r.type);
      await settle();
      if (!forwarded.some((u) => u === 'https://gw.example/exec?px=' + id)) throw new Error(shape + ' did not pass the open to the gateway');
    }
    const bodies = new Set();
    for (let i = 0; i < 40; i++) bodies.add((await get('/i/' + randomHexId_(2000 + i) + '.gif')).body.toString('hex'));
    if (bodies.size < 4) throw new Error('the image never changes');
    const legacy = await get('/o.gif?px=' + randomHexId_(3000));
    if (legacy.status !== 200 || legacy.type !== 'image/gif') throw new Error('mail already sent (old address) stopped getting its image');
    for (const bad of ['/i/notanid.gif', '/i/' + randomHexId_(1) + '.jpg', '/i/' + randomHexId_(1).toUpperCase() + '.gif', '/i/' + randomHexId_(1) + '/../../x.gif']) {
      if ((await get(bad)).status === 200) throw new Error('answered an address the tool never writes: ' + bad);
    }
    if ((await get('/a/' + randomHexId_(4000) + '.png', 'POST')).status !== 404) throw new Error('only GET/HEAD may load the pixel');
  } finally { server.close(); }
});

check('first-mail option: off by default, leaves only a first mail plain, and a follow-up always counts opens', () => {
  const ctx = pixelCtx_();
  const t = (row) => vm.runInContext('campaignTracking_(' + JSON.stringify(row) + ')', ctx);
  if (t({}).opens !== true) throw new Error('a campaign that never set the option must keep counting opens');
  if (t({ skip_first_pixel: '' }).opens !== true || t({ skip_first_pixel: 'FALSE' }).opens !== true) throw new Error('a single mail lost its opens');
  if (t({ skip_first_pixel: 'TRUE' }).opens !== false) throw new Error('the first mail still carries the pixel with the option on');
  if (t({ skip_first_pixel: true, followup_of: 'c1' }).opens !== true) throw new Error('a follow-up must carry the pixel');
  if (t({ skip_first_pixel: true, track_opens: 'FALSE', followup_of: 'c1' }).opens !== false) throw new Error('the option turned opens ON for a campaign that had them off');
  if (t({ skip_first_pixel: 'TRUE', track_clicks: 'TRUE' }).clicks !== true) throw new Error('the option must not touch clicks');
  const store = readFileSync('admin/Store.gs', 'utf8');
  if (!/'skip_first_pixel'\]/.test(store)) throw new Error('Campaigns has no skip_first_pixel column');
  const camp = stripComments_(readFileSync('admin/Campaign.gs', 'utf8'));
  if ((camp.match(/skip_first_pixel:\s*trackingFlag_\(input\.skipFirstPixel/g) || []).length !== 2) throw new Error('create and save must both store the option');
  const ui = readFileSync('admin/ui/NewCampaign.html', 'utf8');
  if (!/id="ncFirstPlain"/.test(ui) || !/skipFirstPixel:\s*S\.trackOpens && S\.skipFirstPixel/.test(ui)) throw new Error('the New campaign screen does not offer or send the option');
});

check('pixel guard: each rule takes the pixel (and where it must, the links) out, and nothing else does', () => {
  const ctx = pixelCtx_();
  const now = new Date('2026-12-18T10:00:00Z');
  const d = (o) => vm.runInContext('pixelGuardDecision_(' + JSON.stringify(Object.assign({ now: now.toISOString() }, o)) + ')', ctx);
  const old = '2026-10-01';
  const clean = d({ rampStartDate: old, bounce: { sent: 50, bounced: 0, rate: 0 }, health: { ok: true, atMs: now - 60000 }, blocklisted: '' });
  if (!clean.pixel || !clean.links) throw new Error('a healthy, settled sender lost tracking: ' + JSON.stringify(clean));
  if (!d({}).pixel) throw new Error('missing facts must never take tracking away');
  const listed = d({ rampStartDate: old, blocklisted: 'Spamhaus DBL' });
  if (listed.pixel || listed.links) throw new Error('a listed domain must take the pixel and the links out');
  const down = d({ rampStartDate: old, health: { ok: false, atMs: now - 10 * 60000 } });
  if (down.pixel || !down.links) throw new Error('a failing pixel host must take only the pixel out');
  if (!d({ rampStartDate: old, health: { ok: false, atMs: now - 5 * 3600000 } }).pixel) throw new Error('an old failure must not keep the pixel out forever');
  const bouncy = d({ rampStartDate: old, bounce: { sent: 40, bounced: 1 + 1, rate: 5 } });
  if (bouncy.pixel || bouncy.links) throw new Error('a sender bouncing above the guard must send plain mail');
  if (!d({ rampStartDate: old, bounce: { sent: 4, bounced: 2, rate: 50 } }).pixel) throw new Error('too few sends to judge must not trip the bounce rule');
  const fresh = d({ rampStartDate: '2026-12-15' });
  if (fresh.pixel || fresh.links || !/warming/.test(fresh.reasons.join())) throw new Error('a sender in its first days must send plain mail');
  if (!d({ rampStartDate: '2026-12-01' }).pixel) throw new Error('the warm-up never ends');
  const g = vm.runInContext(`guardedCampaign_({ id: 'c', track_opens: 'TRUE', track_clicks: 'TRUE', skip_first_pixel: 'TRUE', followup_of: 'p' }, { pixel: false, links: true })`, ctx);
  if (g.track_opens !== false || g.track_clicks !== true || g.id !== 'c') throw new Error('guardedCampaign_ narrowed the wrong thing: ' + JSON.stringify(g));
  const g2 = vm.runInContext(`campaignTracking_(guardedCampaign_({ skip_first_pixel: 'TRUE' }, { pixel: true, links: true }))`, ctx);
  if (g2.opens !== false) throw new Error('an old agent re-reading the handed-out row would put the pixel back on a plain first mail');
  const api = stripComments_(readFileSync('gateway/AgentApi.gs', 'utf8'));
  if (!/const campaign = guard && !isSynthetic \? guardedCampaign_\(job\.campaign, guard\) : job\.campaign;/.test(api)) throw new Error('the gateway does not apply the guard when it hands out mail');
  if (!/function pixelGuard_\(sender, now\)[\s\S]*?CacheService[\s\S]*?pixelGuardDecision_\(/.test(api)) throw new Error('pixelGuard_ must cache the bounce figures and use the shared decision');
});

check('pixel checks: blocklist answers are read correctly, and the 5-minute check never closes the health check\'s pixel issues', () => {
  const ctx = pixelCtx_();
  const v = (o) => vm.runInContext('dblVerdict_(' + JSON.stringify(o) + ')', ctx);
  if (v({ Status: 3 }) !== 'clean') throw new Error('NXDOMAIN means not listed');
  if (v({ Status: 0, Answer: [{ type: 1, data: '127.0.1.2' }] }) !== 'listed') throw new Error('127.0.1.x is a listing');
  if (v({ Status: 0, Answer: [{ type: 1, data: '127.255.255.254' }] }) !== 'unknown') throw new Error('a refused query is not a listing');
  if (v({ Status: 2 }) !== 'unknown' || v(null) !== 'unknown') throw new Error('a failed query is not a listing');
  const r = (h) => vm.runInContext(`registeredDomain_('${h}')`, ctx);
  if (r('links.moveinsync.com') !== 'moveinsync.com' || r('a.b.example.co.in') !== 'example.co.in') throw new Error('wrong registered domain');
  const issues = readFileSync('admin/Issues.gs', 'utf8');
  if (!/HEALTH_CHECK_ISSUE_KINDS = \['selftest', 'pixel_down', 'pixel_blocklisted'\]/.test(issues)) throw new Error('pixel issue kinds are not owned by the health check');
  const mon = stripComments_(readFileSync('admin/Monitor.gs', 'utf8'));
  if (!/runPixelChecks_\(new Date\(\)\)/.test(mon) || !/kinds: HEALTH_CHECK_ISSUE_KINDS/.test(mon)) throw new Error('the health check does not run the pixel checks');
  const tc = stripComments_(readFileSync('admin/TrackingCheck.gs', 'utf8'));
  if (!/SPAMHAUS_DQS_KEY/.test(tc) || !/dq\.spamhaus\.net/.test(tc)) throw new Error('the blocklist check must use the DQS key, not public resolvers');
});

await Promise.all(pendingChecks);
console.log(`\n${pass} passed, ${fail} failed, ${skip} skipped`);
process.exit(fail > 0 ? 1 : 0);

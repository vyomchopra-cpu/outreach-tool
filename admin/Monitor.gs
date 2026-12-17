/**
 * Health monitoring + alerting — the same pattern proven in the Gmail
 * Rewriter's Health.gs, scoped down for this tool's actual shape.
 *
 * Gmail Rewriter buffers events in CacheService because it's a
 * high-frequency request proxy where an inline Sheet write on every call
 * caused a real latency regression. This console has no equivalent request
 * path — an admin's own actions already cost one Apps Script round trip
 * each, and detectors only need to run periodically, not per-request — so
 * detectors here read straight from the Sheet's existing tabs (Queue,
 * Senders, Health, Suppression) on a time trigger. No buffer, no flush step.
 *
 * SETUP (once): visit the admin console with ?setupMonitoring=1 (see
 * admin/Code.gs's doGet) — creates the Incidents sheet and a 15-minute time
 * trigger through the same reliable, authenticated web-app path
 * ?bootstrap=1 already uses, rather than the Apps Script editor's Run
 * button, which proved unreliable enough times this session that nothing
 * new should depend on it. Then set CHAT_WEBHOOK_URL in Script Properties
 * (Google Chat space -> Apps & integrations -> Webhooks -> Add webhook) for
 * alerts. Without it, everything still detects and logs to Incidents — you
 * just get no push. Health tab's "Send test alert" confirms the webhook fires.
 */

const MONITOR_WINDOW_MIN = 60;      // detectors reason over this trailing window
const MONITOR_INTERVAL_MIN = 15;    // how often the trigger fires
const ALERT_COOLDOWN_MIN = 30;      // don't re-alert the same detector inside this window
const STALE_SENDER_MIN = 30;        // matches GOVERNANCE.agentStaleMinutes — kept independent on purpose, see detectStaleSenders

function setupHealthMonitoring_() {
  ensureSchema_(); // creates the Incidents tab if this is the first time — same idempotent bootstrap as everything else
  const exists = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'runHealthCheck_'; });
  if (!exists) ScriptApp.newTrigger('runHealthCheck_').timeBased().everyMinutes(MONITOR_INTERVAL_MIN).create();
  Logger.log('Health monitoring installed — every ' + MONITOR_INTERVAL_MIN + ' min. Set CHAT_WEBHOOK_URL in Script Properties for alerts.');
}

// ─── Detectors ──────────────────────────────────────────────────────────────
// Each is a pure function over freshly-read Sheet state; returns null
// (healthy) or an incident object. Wrapped individually in runDetectors_ so
// one throwing can never blind the rest.




/** Bounce auto-halt already fires (gateway/AgentApi.gs), but a human still needs to be told, not just the kill switch. */
function detectBounceRate_() {
  const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const rows = readRows_('Health', function (h) { return h.date === today; });
  const worst = rows.filter(function (h) { return h.bounce_rate > GOVERNANCE.bounceRateHaltPct && h.bounced >= GOVERNANCE.bounceMinCount; })
    .sort(function (a, b) { return b.bounce_rate - a.bounce_rate; })[0];
  if (!worst) return null;
  return {
    severity: 'critical', detector: 'bounce_rate',
    summary: worst.sender_email + ' bounce rate ' + worst.bounce_rate.toFixed(1) + '% over ' + GOVERNANCE.bounceWindowDays + ' days (pauses at ' + GOVERNANCE.bounceRateHaltPct + '%)',
    detail: worst.bounced + ' bounced today; over the last ' + GOVERNANCE.bounceWindowDays + ' days the rate is above the limit. '
      + 'That sender is paused automatically — other senders keep sending.',
  };
}

/** No detector catches list-quality problems until a real send bounces — this catches it one step earlier, at import. */
function detectVerificationRisk_() {
  if (!reoonConfigured_()) return null;
  const risky = readRows_('Recipients', function (r) {
    return r.status === 'queued' && (r.verify_status === 'invalid' || r.verify_status === 'disposable');
  });
  if (risky.length < 5) return null;
  return {
    severity: 'warn', detector: 'unverified_risk',
    summary: risky.length + ' queued recipient(s) marked invalid/disposable by Reoon but not yet removed',
    detail: 'Campaigns: ' + [...new Set(risky.map(function (r) { return r.campaign_id; }))].join(', ')
      + '. Audience tab -> Hard checks -> remove them before these campaigns launch.',
  };
}



// ─── Alerting ───────────────────────────────────────────────────────────────

/**
 * Configured from the Health tab, not the Apps Script editor. A webhook URL
 * carries its own key in the query string — anyone holding it can post into
 * the space — so it goes into this project's private Script Properties by
 * the same route as the Reoon key (admin/EmailVerify.gs setReoonApiKey) and
 * is never read back into the UI, never logged, and never in the repo.
 */
function getChatWebhookStatus() {
  requireAdmin_();
  const url = PropertiesService.getScriptProperties().getProperty('CHAT_WEBHOOK_URL') || '';
  return {
    configured: !!url,
    // Enough to tell two spaces apart when rotating, not enough to post with.
    hint: url ? url.replace(/^https:\/\/([^/]+).*$/, '$1') + ' · …' + url.slice(-6) : '',
    monitoringInstalled: ScriptApp.getProjectTriggers()
      .some(function (t) { return t.getHandlerFunction() === 'runHealthCheck_'; }),
  };
}

function setChatWebhook(url) {
  const admin = requireAdmin_();
  const clean = String(url || '').trim();
  if (!clean) throw new Error('Webhook URL was empty');
  if (!/^https:\/\/chat\.googleapis\.com\//.test(clean)) {
    throw new Error('That is not a Google Chat webhook — it should start with https://chat.googleapis.com/');
  }
  PropertiesService.getScriptProperties().setProperty('CHAT_WEBHOOK_URL', clean);
  logEvent_(admin, 'config_change', { detail: { action: 'set_chat_webhook' } }); // never the value
  return { configured: true };
}

function clearChatWebhook() {
  const admin = requireAdmin_();
  PropertiesService.getScriptProperties().deleteProperty('CHAT_WEBHOOK_URL');
  logEvent_(admin, 'config_change', { detail: { action: 'clear_chat_webhook' } });
  return { configured: false };
}

/** Installs the recurring health check from the console, so nothing here needs the editor's Run button. */
function installHealthMonitoring() {
  const admin = requireAdmin_();
  setupHealthMonitoring_();
  logEvent_(admin, 'config_change', { detail: { action: 'install_health_monitoring', everyMinutes: MONITOR_INTERVAL_MIN } });
  return { installed: true, everyMinutes: MONITOR_INTERVAL_MIN };
}

function notifyChat_(inc) {
  const url = PropertiesService.getScriptProperties().getProperty('CHAT_WEBHOOK_URL');
  if (!url) return false;
  const icon = inc.severity === 'critical' ? '🔴' : inc.severity === 'warn' ? '🟠' : 'ℹ️';
  const text = icon + ' *MIS Outreach — ' + inc.severity.toUpperCase() + '*\n*' + inc.summary + '*\n' + inc.detail
    + '\n_detector: ' + inc.detector + '_';
  try {
    const res = UrlFetchApp.fetch(url, {
      method: 'post', contentType: 'application/json',
      payload: JSON.stringify({ text: text }), muteHttpExceptions: true,
    });
    return res.getResponseCode() === 200;
  } catch (err) {
    console.error('[monitor] chat notify failed: ' + err.message);
    return false;
  }
}


/**
 * The 15-minute health trigger. Its job is now narrow: the SELF-TEST, which watches the machinery
 * (is the gateway answering, does escaping still hold, did an approval register). Everything that
 * watches the DATA — stuck senders, halted campaigns, bounces — moved to admin/Issues.gs, which
 * runs every 5 minutes and resolves what clears. A self-test failure is an issue like any other:
 * it appears, and it goes away by itself when the probe passes again.
 */
function runHealthCheck_() {
  const found = [];
  try {
    runSelfTestProbes_().probes.filter(function (p) { return !p.ok; }).forEach(function (p) {
      found.push({
        kind: 'selftest', key: 'selftest:' + p.name.toLowerCase().replace(/[^a-z]+/g, '_'),
        severity: p.severity === 'warn' ? 'warn' : 'critical', people: 1,
        summary: 'Self-test: ' + p.name,
        detail: p.detail + (p.repairable ? ' — repairable from Admin → Diagnostics.' : ''),
      });
    });
  } catch (e) {
    found.push({ kind: 'selftest', key: 'selftest:run', severity: 'warn', people: 1,
      summary: 'The self-test could not run', detail: String(e && e.message || e) });
  }
  return runIssueCheck_(new Date(), found, { kinds: ['selftest'] });
}

/** Admin-callable "check now": the self-test AND the data check, right away. */
function runHealthCheckNow() {
  requireAdmin_();
  const selfTest = runHealthCheck_();
  const data = runIssueCheck_(new Date());
  return { checked: new Date().toISOString(), opened: selfTest.opened + data.opened, resolved: selfTest.resolved + data.resolved };
}

/**
 * What the old Health screen calls "recent incidents", now read from Issues: open ones first,
 * then those resolved in the last week. Same shape as before plus a state, so a resolved alert
 * can never again be mistaken for a live one.
 */
function getRecentIncidents() {
  requireAdmin_();
  ensureTab_('Issues');
  const weekAgo = Date.now() - 7 * 864e5;
  return readRows_('Issues', function (i) { return i.state === 'open' || (i.resolved_at && new Date(i.resolved_at).getTime() > weekAgo); })
    .sort(function (a, b) { return (a.state === 'open' ? 0 : 1) - (b.state === 'open' ? 0 : 1) || new Date(b.opened_at) - new Date(a.opened_at); })
    .slice(0, 30)
    .map(function (i) {
      return { ts: i.opened_at, severity: i.severity, detector: i.kind, summary: i.summary, detail: i.detail,
        notified: i.notified || 'nobody emailed', count: 1, state: i.state, resolvedAt: i.resolved_at || '', assignedTo: i.assigned_to || '', due: i.due_date || '' };
    });
}

/** UI-callable, not editor-only — same reliability reasoning as everything else in this file's header comment. */
function sendTestAlert() {
  requireAdmin_();
  const ok = notifyChat_({
    severity: 'warn', detector: 'test_alert',
    summary: 'Test alert from MIS Outreach health monitoring',
    detail: 'If you see this in Chat, the webhook is wired correctly. Safe to ignore.',
  });
  return { sent: ok };
}

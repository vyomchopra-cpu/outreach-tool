/**
 * The Home screen's data: one read model, so a number that appears twice cannot disagree.
 *
 * Two rules shape it.
 *
 * 1. An unobservable number is never shown as zero. Replies and bounces are only visible when a
 *    sender's app can read headers (the Gmail API). Without that, "0% bounced" would look like safety
 *    while meaning "we cannot tell". Every metric carries a state — measured / unavailable / manual —
 *    and the screen words each one accordingly.
 * 2. Problems are ranked by how many people they affect times how long they have been open, so the
 *    thing at the top is the thing most worth fixing first. Healthy campaigns are marked, not hidden
 *    here — hiding them is the screen's choice, so an admin can still expand them.
 */
const STATUS_LABELS = {
  draft: 'Not started', preflight_passed: 'Ready to send', awaiting_approval: 'Waiting for approval',
  seeding: 'Testing', canary: 'First emails out', canary_wait: 'First emails out', releasing: 'Scheduling the rest',
  running: 'Sending', completed: 'Finished', paused: 'Stopped', halted: 'Halted',
};

function pctOf_(n, of) {
  return of > 0 ? Math.round((n / of) * 1000) / 10 : 0;
}

function homeCapabilities_(senders, now) {
  const live = senders.filter(function (s) { return senderState_(s, now).canSend; });
  const signals = live.length > 0 && live.every(function (s) { return s.capabilities && s.capabilities.signals === true; });
  return {
    replyDetection: signals, bounceDetection: signals,
    verification: reoonConfigured_(),
    singleTouchOnly: !ALLOW_MULTI_TOUCH,
  };
}

/** Standing facts the user needs to read the numbers correctly — not problems, so they never count as issues. */
function homeNotices_(caps) {
  const n = [];
  if (!caps.replyDetection) {
    n.push('We can\'t see replies or bounces yet, so those numbers show as "not measurable" rather than zero. Check each sender\'s inbox for replies.');
  }
  if (caps.singleTouchOnly) {
    n.push('Each campaign sends one email per person. A follow-up is a separate campaign you start on purpose (up to two per person, ' + FOLLOWUP_MIN_DAYS
      + '+ days apart). Until reply detection is live, whoever builds it has to confirm they checked the inbox for replies.');
  }
  if (!caps.verification) {
    n.push('Addresses are not being verified before sending, so some may bounce. Adding a Reoon key turns this on.');
  }
  return n;
}

/**
 * The share of these sent emails whose reply or bounce could be matched to a
 * person. Matching uses the Message-ID recorded at send time, and anything sent
 * without the Gmail API has none: a bounce to it can never show up here.
 */
function traceableShare_(sentRows) {
  if (!sentRows.length) return 1;
  return sentRows.filter(function (q) { return !!q.sent_message_id; }).length / sentRows.length;
}

function campaignMetrics_(campaign, recipients, sentRows, sendersByEmail, now, tracking) {
  const sentCount = sentRows.length;
  const pool = String(campaign.sender_pool || '').split(',').filter(Boolean);
  const traceable = traceableShare_(sentRows) >= 0.95; // a rare failed ID lookup must not blank a whole campaign
  const signalsOn = traceable && pool.length > 0 && pool.every(function (e) {
    const s = sendersByEmail[e];
    return s && s.capabilities && s.capabilities.signals === true;
  });
  // Replies and bounces are only found when the sender's app runs and looks at the inbox. If it has stopped, the count
  // is what was known when it stopped, and a 0 there is not "nobody replied". The screen is told who and since when.
  const behind = signalsOn ? pool.map(function (e) { return sendersByEmail[e]; }).filter(function (s) { return senderState_(s, now).stale; }) : [];
  const stale = behind.length ? {
    who: behind.map(senderLabel_).join(', '),
    since: behind.map(function (s) { return s.last_heartbeat ? new Date(s.last_heartbeat).getTime() : 0; })
      .reduce(function (a, b) { return Math.min(a, b); }),
  } : null;
  if (stale) stale.since = stale.since ? istLabel_(new Date(stale.since)) : '';
  const replied = recipients.filter(function (r) { return r.status === 'replied'; }).length;
  const bounced = recipients.filter(function (r) { return r.status === 'bounced'; }).length;
  const meetings = recipients.filter(function (r) { return !!r.meeting_at; }).length;
  const bouncePct = pctOf_(bounced, sentCount);

  // Opens come from the tracking image, not from reading anyone's mail, so they do not need the Gmail API. They are a
  // hint, not proof: Apple Mail and Gmail can load the image with nobody reading, and the gateway flags the ones that
  // look automatic. "Likely read" counts people with at least one open that is not flagged — the same rule, and the
  // same denominator (emails sent), as the Results tab, so the two can never disagree.
  let opens;
  if (!campaignTracking_(campaign).opens) {
    opens = { state: 'unavailable', why: 'Open tracking is off for this campaign' };
  } else {
    const anyOpen = {};
    const likelyRead = {};
    (tracking || []).forEach(function (t) {
      if (t.kind !== 'open') return;
      anyOpen[t.recipient_id] = true;
      const machine = t.machine_suspected === true || String(t.machine_suspected).toUpperCase() === 'TRUE';
      if (!machine) likelyRead[t.recipient_id] = true;
    });
    const read = Object.keys(likelyRead).length;
    opens = { state: 'measured', count: read, any: Object.keys(anyOpen).length, of: sentCount, pct: pctOf_(read, sentCount),
      // via our own address, or the Google one (which cannot serve a real image and may miss some opens)
      via: TRACKING_PIXEL_BASE ? 'own' : 'google' };
  }
  // Clicks: people who followed at least one link. Only countable when links were rewritten for this campaign.
  let clicks;
  if (!campaignTracking_(campaign).clicks) {
    clicks = { state: 'unavailable', why: 'Link-click counting is off for this campaign' };
  } else {
    const clicked = {};
    (tracking || []).forEach(function (t) { if (t.kind === 'click') clicked[t.recipient_id] = true; });
    const n = Object.keys(clicked).length;
    clicks = { state: 'measured', count: n, of: sentCount, pct: pctOf_(n, sentCount) };
  }
  return {
    opens: opens,
    clicks: clicks,
    replies: signalsOn
      ? { state: 'measured', count: replied, of: sentCount, pct: pctOf_(replied, sentCount), stale: stale }
      : { state: 'unavailable', why: 'Replies can\'t be seen yet' },
    bounces: signalsOn
      ? { state: 'measured', count: bounced, of: sentCount, pct: bouncePct, limit: GOVERNANCE.bounceRateHaltPct, over: bouncePct > GOVERNANCE.bounceRateHaltPct, stale: stale }
      : { state: 'unavailable', why: 'Bounces can\'t be seen yet', limit: GOVERNANCE.bounceRateHaltPct },
    meetings: { state: 'manual', count: meetings, why: 'Logged by hand' },
  };
}

/** What a self-serve member's Home may contain: their own campaigns, problems that touch them, and nothing that fixes the machinery. */
const MEMBER_FIXES = ['stop', 'release', 'nudge'];

function buildHomeModel_(now, onlyFor) {
  ensureTab_('Issues');
  const senders = readRows_('Senders');
  const sendersByEmail = {};
  senders.forEach(function (s) { sendersByEmail[s.email] = s; });
  const campaigns = readRows_('Campaigns', function (c) { return c.status !== TEST_CAMPAIGN_STATUS; })
    .sort(function (a, b) { return new Date(b.created_at) - new Date(a.created_at); })
    .filter(function (c) { return !onlyFor || ownsCampaign_(onlyFor, 'member', c); }).slice(0, 40);
  const ids = {};
  campaigns.forEach(function (c) { ids[c.id] = true; });
  const recipients = readRows_('Recipients', function (r) { return ids[r.campaign_id]; });
  const tracking = readRows_('Tracking', function (t) { return ids[t.campaign_id]; });
  const queue = readRows_('Queue', function (q) { return ids[q.campaign_id] && isProspectQueueRow_(q); });
  const openIssues = readRows_('Issues', function (i) { return i.state === 'open'; });
  const caps = homeCapabilities_(senders, now);
  const todayIso = localDate_(now);

  const issues = openIssues.map(function (i) {
    const hoursOpen = hoursBetween_(i.opened_at, now);
    const campaign = campaigns.filter(function (c) { return c.id === i.campaign_id; })[0];
    return {
      id: i.id, kind: i.kind, severity: i.severity, summary: i.summary, detail: i.detail,
      people: Number(i.people) || 1, openedAt: i.opened_at, hoursOpen: Math.round(hoursOpen * 10) / 10,
      // people affected x time open, with red problems weighted 10x: a stuck sender outranks a routine reminder
      // unless the reminder is far bigger or far older. The weight is the only thing that makes "critical" mean something here.
      score: Math.round((Number(i.people) || 1) * (1 + hoursOpen) * (i.severity === 'critical' ? 10 : 1)),
      campaignId: i.campaign_id || '', campaignName: campaign ? campaign.name : '', senderEmail: i.sender_email || '',
      assignedTo: i.assigned_to || '', due: i.due_date || '', overdue: !!i.due_date && String(i.due_date) < todayIso,
      note: i.note || '',
      fixes: issueFixes_(i.kind).filter(function (f) { return !onlyFor || MEMBER_FIXES.indexOf(f.id) !== -1; }),
    };
  }).filter(function (i) { return i.kind !== 'selftest'; }) // diagnostics live under Admin, not on everyone's Home
    .filter(function (i) {
      if (!onlyFor) return true;
      // a member sees a problem only if it is about their campaigns, one of their senders, or the global stop
      return i.kind === 'kill_switch_on' || campaigns.some(function (c) {
        return c.id === i.campaignId || (i.senderEmail && String(c.sender_pool || '').split(',').indexOf(i.senderEmail) !== -1);
      });
    })
    .sort(function (a, b) {
      return b.score - a.score || (b.severity === 'critical' ? 1 : 0) - (a.severity === 'critical' ? 1 : 0);
    });

  const campaignRows = campaigns.map(function (c) {
    const mine = recipients.filter(function (r) { return r.campaign_id === c.id; });
    const rows = queue.filter(function (q) { return q.campaign_id === c.id; });
    const sentRows = rows.filter(function (q) { return q.status === 'sent'; });
    const sent = sentRows.length;
    const pending = rows.filter(function (q) { return q.status === 'pending' || q.status === 'claimed'; });
    const left = mine.filter(function (r) { return r.status === 'queued' || r.status === 'scheduled'; }).length;
    const lastDue = pending.reduce(function (m, q) { const t = new Date(q.due_at_utc).getTime(); return t > m ? t : m; }, 0);
    const pool = String(c.sender_pool || '').split(',').filter(Boolean);
    const problems = issues.filter(function (i) { return i.campaignId === c.id || (i.senderEmail && pool.indexOf(i.senderEmail) !== -1); });
    return {
      id: c.id, name: c.name, status: c.status, statusLabel: STATUS_LABELS[c.status] || c.status, note: c.auto_note || '',
      people: mine.length, sent: sent, left: left, finishesOn: lastDue ? new Date(lastDue).toISOString().slice(0, 10) : '',
      requester: requesterOf_(c), runner: runnerOf_(c), senders: pool,
      metrics: campaignMetrics_(c, mine, sentRows, sendersByEmail, now, tracking.filter(function (t) { return t.campaign_id === c.id; })),
      problemCount: problems.length, problem: problems.length > 0,
      active: ISSUE_ACTIVE_CAMPAIGN_STATUSES.indexOf(c.status) !== -1,
    };
  });

  const sendersReady = senders.filter(function (s) { const st = senderState_(s, now); return st.canSend && !st.stale; }).length;
  const activeCampaigns = campaignRows.filter(function (c) { return c.active; });
  const finish = activeCampaigns.map(function (c) { return c.finishesOn; }).filter(Boolean).sort().pop() || '';
  const critical = issues.filter(function (i) { return i.severity === 'critical'; }).length;

  return {
    generatedAt: now.toISOString(),
    state: campaigns.length === 0 ? 'empty' : (issues.length ? 'problems' : 'healthy'),
    verdict: {
      open: issues.length, critical: critical, sending: activeCampaigns.length, finishesOn: finish,
      line: issues.length
        ? issues.length + (issues.length === 1 ? ' thing needs' : ' things need') + ' you'
        : (campaigns.length ? 'Nothing needs you' : 'No campaigns yet'),
    },
    issues: issues, campaigns: campaignRows,
    senders: { ready: sendersReady, total: senders.length },
    capabilities: caps, notices: homeNotices_(caps),
  };
}

function getHomeModel() {
  const actor = requireMember_();
  return buildHomeModel_(new Date(), callerRole_() === 'member' ? actor : '');
}

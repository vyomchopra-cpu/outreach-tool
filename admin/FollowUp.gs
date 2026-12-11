/**
 * Follow-ups: a second (or third) email to people who got a campaign and have not answered.
 *
 * Nothing here is automatic. A follow-up is a SEPARATE campaign that a person starts on purpose, aimed at a saved
 * list built from an earlier campaign's recipients. It runs through exactly the same gates as any campaign
 * (approval, test send, first five, caps, the 9–5 window). On top of that, the rules below are enforced on the
 * server — the page only shows them:
 *
 *   - only people who were sent the email and have NOT replied, bounced or opted out, and are not suppressed;
 *   - at least FOLLOWUP_MIN_DAYS since their last email, so it never feels like pestering;
 *   - at most FOLLOWUP_MAX_DEPTH follow-ups in a chain: three emails to anyone, ever;
 *   - nobody already on a later campaign or waiting to be emailed by another, so a person is never followed up twice at once;
 *   - from the same sender(s) as the first email, so it is never a stranger writing "as a follow-up";
 *   - while the senders' replies cannot be read automatically, the person building the list must say they checked
 *     the inbox(es) for replies — and name any who replied, who are then removed. That statement is recorded (who,
 *     when) and goes stale after FOLLOWUP_CHECK_FRESH_HOURS. A member can say it only about their own inbox; for
 *     anyone else's, an admin does.
 *
 * "Opened" and "didn't open" are offered as ways to choose who to follow up, but opens are a hint, not proof:
 * Apple Mail and Gmail can fetch the tracking image with nobody reading. The screen says so next to the choice.
 */
const FOLLOWUP_MIN_DAYS = 3;
const FOLLOWUP_MAX_DEPTH = 2;
const FOLLOWUP_CHECK_FRESH_HOURS = 24;
const FOLLOWUP_SEGMENTS = {
  all: 'everyone who hasn\'t replied',
  opened: 'looks like they opened it',
  notOpened: 'no sign they opened it',
};

function followUpFlag_(v) { return v === true || v === 'true' || v === 'TRUE' || v === 1 || v === '1'; }

/** How many campaigns this one is a follow-up of, going back: 0 for an original. */
function campaignDepth_(campaign) {
  let depth = 0;
  let c = campaign;
  const seen = {};
  while (c && c.followup_of && !seen[c.id] && depth < 10) {
    seen[c.id] = true;
    c = findRow_('Campaigns', c.followup_of);
    depth++;
  }
  return depth;
}

function poolOf_(campaign) {
  return String(campaign.sender_pool || '').split(',').filter(Boolean);
}

/** Can every sender in the pool see replies by themselves (the Gmail API)? If not, a person has to check. */
function poolSeesReplies_(pool) {
  const senders = {};
  readRows_('Senders').forEach(function (s) { senders[s.email] = s; });
  return pool.length > 0 && pool.every(function (e) { return senders[e] && senders[e].capabilities && senders[e].capabilities.signals === true; });
}

/** 'auto' (replies are read for us), 'attest' (this person may vouch for the inbox), or 'blocked' (they may not). */
function replyCheckMode_(pool, actor, role) {
  if (poolSeesReplies_(pool)) return 'auto';
  if (role === 'admin') return 'attest';
  if (pool.length === 1 && String(pool[0]).toLowerCase() === actor) return 'attest';
  return 'blocked';
}

/**
 * Who could be followed up from this campaign right now, and why everyone else could not. Reads only; the rules above.
 * Returns { people: [recipient rows, each with .seen = {any, human}], excluded: {...}, earliest: ms or 0 }.
 */
function followUpAudience_(campaign, now) {
  const recs = readRows_('Recipients', function (r) { return r.campaign_id === campaign.id; });
  const lastSent = {};
  readRows_('Queue', function (q) { return q.campaign_id === campaign.id && isProspectQueueRow_(q) && q.status === 'sent'; }).forEach(function (q) {
    const t = new Date(q.sent_at).getTime();
    if (t && (!lastSent[q.recipient_id] || t > lastSent[q.recipient_id])) lastSent[q.recipient_id] = t;
  });
  const seen = {};
  readRows_('Tracking', function (t) { return t.campaign_id === campaign.id; }).forEach(function (t) {
    if (t.kind !== 'open' && t.kind !== 'click') return;
    const s = seen[t.recipient_id] || (seen[t.recipient_id] = { any: false, human: false });
    s.any = true;
    if (t.kind === 'click' || !followUpFlag_(t.machine_suspected)) s.human = true;
  });
  const suppressed = suppressionSet_();
  const created = new Date(campaign.created_at).getTime();
  const later = {};
  readRows_('Campaigns', function (x) { return x.id !== campaign.id && new Date(x.created_at).getTime() >= created; }).forEach(function (x) { later[x.id] = true; });
  const busy = {};
  readRows_('Recipients', function (r) {
    if (r.campaign_id === campaign.id) return false;
    return (later[r.campaign_id] && ['queued', 'scheduled', 'sent'].indexOf(r.status) !== -1) || r.status === 'queued' || r.status === 'scheduled';
  }).forEach(function (r) { busy[String(r.email).toLowerCase()] = true; });

  const out = { people: [], excluded: { replied: 0, bounced: 0, optedOut: 0, notSentYet: 0, alreadyFollowedUp: 0, tooRecent: 0 }, earliest: 0 };
  const wait = FOLLOWUP_MIN_DAYS * 86400000;
  recs.forEach(function (r) {
    const email = String(r.email).toLowerCase();
    if (suppressed[email] || r.status === 'unsubscribed') out.excluded.optedOut++;
    else if (r.status === 'replied') out.excluded.replied++;
    else if (r.status === 'bounced') out.excluded.bounced++;
    else if (r.status !== 'sent') out.excluded.notSentYet++;
    else if (busy[email]) out.excluded.alreadyFollowedUp++;
    else if (!lastSent[r.id] || now.getTime() - lastSent[r.id] < wait) {
      out.excluded.tooRecent++;
      if (lastSent[r.id] && (!out.earliest || lastSent[r.id] + wait < out.earliest)) out.earliest = lastSent[r.id] + wait;
    } else { r.seen = seen[r.id] || { any: false, human: false }; out.people.push(r); }
  });
  return out;
}

function followUpPick_(people, segment) {
  if (segment === 'opened') return people.filter(function (r) { return r.seen.human; });
  if (segment === 'notOpened') return people.filter(function (r) { return !r.seen.any; });
  return people;
}

function followUpOptions_(campaign, actor, role, now) {
  const pool = poolOf_(campaign);
  const depth = campaignDepth_(campaign);
  const mode = replyCheckMode_(pool, actor, role);
  const senders = {};
  readRows_('Senders').forEach(function (s) { senders[s.email] = s; });
  const names = pool.map(function (e) { return (senders[e] && senders[e].display_name) || e.split('@')[0]; });
  const out = { campaignId: campaign.id, name: campaign.name, subject: campaign.subject, depth: depth, maxDepth: FOLLOWUP_MAX_DEPTH, minDays: FOLLOWUP_MIN_DAYS,
    eligible: false, reason: '', segments: [], excluded: {}, earliestOn: '', pool: pool,
    replyCheck: { mode: mode, senders: names, freshHours: FOLLOWUP_CHECK_FRESH_HOURS },
    trackingOn: followUpFlag_(campaign.track_opens), signalsOn: mode === 'auto' };
  if (['running', 'completed', 'paused'].indexOf(campaign.status) === -1) {
    out.reason = campaign.status === 'halted' ? 'This campaign was halted — fix what stopped it before following up.' : 'There\'s nothing to follow up yet — this campaign hasn\'t started sending.';
    return out;
  }
  if (depth >= FOLLOWUP_MAX_DEPTH) { out.reason = 'This is already follow-up ' + depth + '. We stop at three emails to anyone.'; return out; }
  if (mode === 'blocked') {
    out.reason = 'We can\'t see replies in ' + names.join(' or ') + '\'s inbox yet, so an admin has to run this follow-up after checking it — or wait until reply detection is switched on.';
    return out;
  }
  const audience = followUpAudience_(campaign, now);
  out.excluded = audience.excluded;
  out.segments = Object.keys(FOLLOWUP_SEGMENTS).map(function (id) { return { id: id, label: FOLLOWUP_SEGMENTS[id], count: followUpPick_(audience.people, id).length }; });
  if (audience.earliest) out.earliestOn = new Date(audience.earliest).toISOString().slice(0, 10);
  if (audience.people.length === 0) {
    const e = audience.excluded;
    out.reason = e.tooRecent ? 'Everyone was emailed less than ' + FOLLOWUP_MIN_DAYS + ' days ago. The earliest follow-up is ' + (out.earliestOn || 'in a few days') + '.'
      : 'Nobody is left to follow up with (' + e.replied + ' replied, ' + e.optedOut + ' opted out, ' + e.bounced + ' bounced, ' + e.alreadyFollowedUp + ' already followed up).';
    return out;
  }
  out.eligible = true;
  return out;
}

/**
 * Why a follow-up list cannot be started right now — empty when it can. Used by the checks screen (so problems show
 * in red before anyone presses Send) and by startAutoCampaign (which refuses). Re-derives everything: the list was
 * built some time ago, and people may have replied or been emailed since.
 */
function followUpProblems_(list, pool, actor, role, now) {
  if (!list || !list.followup_of) return [];
  const parent = findRow_('Campaigns', list.followup_of);
  if (!parent) return ['The campaign this follow-up was built from no longer exists.'];
  if (!ownsCampaign_(actor, role, parent)) return ['That follow-up list was built from a campaign that isn\'t yours.'];
  const opt = followUpOptions_(parent, actor, role, now);
  const out = [];
  const same = function (a, b) { return a.slice().sort().join() === b.slice().sort().join(); };
  if (!same(pool, poolOf_(parent))) out.push('A follow-up has to come from the same sender(s) as the first email: ' + opt.replyCheck.senders.join(', ') + '.');
  if (opt.depth >= FOLLOWUP_MAX_DEPTH || opt.replyCheck.mode === 'blocked' || ['running', 'completed', 'paused'].indexOf(parent.status) === -1) { out.push(opt.reason); return out; }
  const still = {};
  followUpAudience_(parent, now).people.forEach(function (r) { still[String(r.email).toLowerCase()] = true; });
  const gone = readRows_('ListMembers', function (m) { return m.list_id === list.id; }).filter(function (m) { return !still[String(m.email).toLowerCase()]; }).length;
  if (gone) out.push(gone + ' of these people have replied, opted out or been emailed since you built this list. Build it again (one click) so nobody is missed.');
  if (opt.replyCheck.mode !== 'auto') {
    const at = list.reply_check_at ? new Date(list.reply_check_at).getTime() : 0;
    if (!list.reply_check_by || !at || now.getTime() - at > FOLLOWUP_CHECK_FRESH_HOURS * 3600000) {
      out.push('The check for replies is more than ' + FOLLOWUP_CHECK_FRESH_HOURS + ' hours old. Check the inbox again and build the list again.');
    }
  }
  return out;
}

// ───────────────────────────── public ─────────────────────────────

/** What a follow-up of this campaign would involve, for the Campaigns screen. */
function followUpOptions(campaignId) {
  const actor = requireMember_();
  const role = callerRole_();
  const campaign = getCampaign_noAuth_(campaignId);
  assertOwnsCampaign_(actor, role, campaign);
  return followUpOptions_(campaign, actor, role, new Date());
}

/**
 * Builds the saved list for a follow-up. check = { done: true, replied: 'a@x.com\nb@y.com' } is required unless the
 * senders' replies are read automatically: it is the statement that the inbox(es) were checked, and anyone named in
 * `replied` is recorded as having replied (and so left out) before the list is made.
 */
function createFollowUpList(campaignId, segment, check) {
  const actor = requireMember_();
  const role = callerRole_();
  const campaign = getCampaign_noAuth_(campaignId);
  assertOwnsCampaign_(actor, role, campaign);
  if (!FOLLOWUP_SEGMENTS[segment]) throw new Error('Choose who to follow up with.');
  const now = new Date();
  const opts = followUpOptions_(campaign, actor, role, now);
  if (!opts.eligible) throw new Error(opts.reason);

  let checkBy = '';
  let checkAt = '';
  let checkNote = '';
  let unknown = [];
  if (opts.replyCheck.mode !== 'auto') {
    if (!check || check.done !== true) throw new Error('Tick the box to say you\'ve checked ' + opts.replyCheck.senders.join(' and ') + '\'s inbox for replies.');
    let marked = 0;
    String(check.replied || '').split(/[\s,;]+/).map(function (e) { return e.trim().toLowerCase(); }).filter(Boolean).forEach(function (email) {
      try { manuallyMarkReplied_(campaign.id, email, actor); marked++; } catch (e) { unknown.push(email); }
    });
    checkBy = actor; checkAt = now; checkNote = marked + ' reply' + (marked === 1 ? '' : 's') + ' recorded' + (unknown.length ? '; not on this campaign: ' + unknown.join(', ') : '');
  }
  const audience = followUpAudience_(campaign, now); // after the replies above were recorded
  const people = followUpPick_(audience.people, segment);
  if (people.length === 0) throw new Error('Nobody is left in that group once replies are removed.');

  const id = newListId_();
  const stamp = now.toISOString().slice(0, 16).replace('T', ' ');
  const name = ('Follow-up — ' + campaign.name + ' — ' + FOLLOWUP_SEGMENTS[segment]).slice(0, LIST_NAME_MAX - 19) + ' · ' + stamp;
  withLock_(function () {
    appendRows_('ListMembers', people.map(function (r) {
      const email = String(r.email).toLowerCase();
      return { list_id: id, email: email, first_name: r.first_name || '', last_name: r.last_name || '', company: r.company || '', title: r.title || '',
        recipient_tz: r.recipient_tz || '', custom: r.custom || {}, verify_status: r.verify_status || '', member_id: id + ':' + email };
    }));
    appendRows_('Lists', [{ id: id, name: name, created_by: actor, created_at: now, member_count: people.length, source_file: 'follow-up of ' + campaign.id, status: 'active',
      followup_of: campaign.id, followup_segment: segment, reply_check_by: checkBy, reply_check_at: checkAt, reply_check_note: checkNote }]);
  });
  logEvent_(actor, 'admin_action', { campaignId: campaign.id, detail: { action: 'create_followup_list', listId: id, segment: segment, count: people.length, check: checkNote } });
  return { listId: id, name: name, count: people.length, segment: segment, label: FOLLOWUP_SEGMENTS[segment], pool: opts.pool, parentName: campaign.name,
    parentSubject: campaign.subject, depth: opts.depth + 1, excluded: audience.excluded, notOnCampaign: unknown, checked: opts.replyCheck.mode !== 'auto' };
}

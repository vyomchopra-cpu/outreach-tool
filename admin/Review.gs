/**
 * "Checks" — the guardrails, in words a person can act on.
 *
 * Every protection in this tool is enforced on the server whatever the screen shows (preflight,
 * the first-five rule, the 24-hour test, daily caps, the sending window, opt-outs). This does not
 * enforce anything; it READS the same state and explains it at the moment it applies: "42 of 600
 * addresses look risky and will be skipped", "Asha can send 20 a day, so this finishes Thursday".
 * A line is 'ok', 'warn' (worth a look) or 'block' (cannot send until fixed).
 */
function plainPreflightLine_(check, isAdmin) {
  const ok = check.ok !== false;
  const d = check.detail || '';
  const map = {
    sender_pool_assigned: ['A sender is chosen', 'Choose who this goes from'],
    merge_tokens_resolve: ['Every field in your message is one we can fill in', 'Your message uses a field this list doesn\'t have — ' + d],
    merge_values_for_everyone: ['Everyone on the list has a value for every field you used', d],
    unsubscribe_present: ['The opt-out line is in', 'The message has no opt-out line, which every email must carry'],
    under_size_limit: ['The message is a good size for Gmail', 'The message is too big — Gmail would cut it off'],
    no_images_first_touch: ['No pictures (they hurt delivery in a first email)', 'Remove the picture(s) — images in a first email often land in spam'],
    link_limit: ['Links: ' + d, 'Too many links for a first email — keep it to one (' + d + ')'],
    plain_text_nonempty: ['The message has readable text', 'The message has no readable text'],
    spam_word_lint: ['No phrases that trigger spam filters', 'These phrases can trigger spam filters: ' + d],
    subject_quality: ['The subject line looks good', 'Subject line: ' + d],
    preheader_present: ['The preview text is set', 'Preview text: ' + d],
    body_length: ['The length is fine (' + d + ')', 'Quite long: ' + d],
    template_placeholders_filled: ['No leftover fill-in text', 'There is still fill-in text to replace — ' + d],
    click_tracking_on: ['Click tracking is off', 'Click tracking is on: ' + d],
  };
  const m = map[check.name];
  if (!m) return null; // interval details etc. belong under Advanced, not in front of everyone
  const line = { id: check.name, level: ok ? 'ok' : (check.blocking === false ? 'warn' : 'block'), text: ok ? m[0] : m[1] };
  // An admin waived this rule for this campaign: still shown, in the same words, but it no longer stops the send.
  if (check.overridden) { line.overridden = true; line.text = m[1] + ' — allowed by an admin for this campaign'; }
  // ...or could: the screen offers "send anyway" only where the server would honour it.
  else if (line.level === 'block' && isAdmin && preflightOverridable_().indexOf(check.name) !== -1) line.canOverride = true;
  return line;
}

function reviewDraft(input) {
  const actor = requireMember_();
  const role = callerRole_();
  if (input.listId) assertOwnsList_(actor, role, findRow_('Lists', input.listId));
  return reviewDraft_(input, actor, new Date(), role);
}

function reviewDraft_(input, actor, now, role) {
  const pool = (input.senderPool || []).filter(Boolean);
  const checks = [];
  const add = function (id, level, text) { checks.push({ id: id, level: level, text: text }); };
  const isAdmin = (role || 'admin') === 'admin';

  // ── the message itself (the same preflight a launch runs) ──
  // The simple editor's text is checked the way it will be sent: cleaned, with the opt-out line added.
  const body = input.bodyMode === 'simple' ? withComplianceFooter_(sanitizeSimpleHtml_(input.bodySource)) : String(input.bodySource || '');
  const pseudo = {
    id: '', subject: String(input.subject || ''), preheader: String(input.preheader || ''), body_source: body,
    sender_pool: pool.join(','), interval_minutes: input.intervalMinutes || '', send_window: isAdmin ? sendWindowText_(input.sendWindow) : '', track_opens: input.trackOpens, track_clicks: input.trackClicks, skip_first_pixel: input.skipFirstPixel,
    // a member's waiver is ignored here exactly as it is when the campaign is created
    preflight_overrides: isAdmin ? cleanPreflightOverrides_(input.preflightOverrides).join(',') : '',
  };
  // The people on the chosen list (minus the ones verification will leave out), so the message is checked against
  // the columns they really have and every person is checked for blanks — here, before Send.
  const listPeople = input.listId ? readRows_('ListMembers', function (m) {
    return m.list_id === input.listId && riskyBuckets_().indexOf(m.verify_status) === -1;
  }) : [];
  runPreflight_(pseudo, listPeople).checks.forEach(function (c) { const line = plainPreflightLine_(c, isAdmin); if (line) checks.push(line); });

  // ── the people ──
  let people = null;
  if (!input.listId) {
    add('list', 'block', 'Choose who this goes to');
  } else {
    people = listSummary_(input.listId);
    const left = [];
    Array.prototype.push.apply(left, people.skippedLines || []);
    if (people.risky) left.push(people.risky + ' look risky');
    add('list', people.sendable > 0 ? 'ok' : 'block',
      people.sendable > 0
        ? people.sendable + ' of ' + people.total + ' people will get this' + (left.length ? ' — ' + left.join(' and ') + ', so ' + (people.suppressed + people.risky === 1 ? 'they\'ll be' : 'they\'ll be') + ' skipped' : '')
        : 'Nobody on this list can be emailed (' + left.join(', ') + ')');
    // A file sent with every email: say plainly that it is there, and refuse here what Send would refuse.
    if (input.attachment) {
      const attProblem = attachmentProblem_(input.attachment.name, input.attachment.sizeBytes);
      if (attProblem) add('attachment', 'block', attProblem);
      else add('attachment', 'warn', '"' + attachmentCleanName_(input.attachment.name) + '" (' + attachmentSizeLabel_(Number(input.attachment.sizeBytes))
        + ') goes with every email. A file on a first email makes spam filters more wary — a link in the text is safer when it will do');
    }
    if (people.verificationOn && people.unverified > 0) {
      add('verify', 'block', people.unverified + ' addresses haven\'t been checked yet — check them first so bad ones are left out');
    } else if (!people.verificationOn) {
      add('verify', 'warn', 'Address checking is switched off for now, so some may bounce. The first five go out first, and a sender is paused if too many come back');
    } else if (people.risky) {
      add('verify', 'ok', 'Addresses were checked; ' + people.risky + ' look risky and are being left out');
    } else {
      add('verify', 'ok', 'Addresses were checked and look fine');
    }
    const lrow = findRow_('Lists', input.listId);
    if (lrow && lrow.followup_of) {
      followUpProblems_(lrow, pool, actor, role || 'admin', now).forEach(function (p) { add('followup', 'block', p); });
      const parent = findRow_('Campaigns', lrow.followup_of);
      add('followup_info', 'ok', 'This is a follow-up to "' + (parent ? parent.name : 'an earlier campaign') + '": ' + people.sendable
        + ' people who haven\'t replied, as far as we can tell. They get one more email, from the sender who wrote to them first.');
    }
    if (people.previouslyEmailed) add('again', 'warn', people.previouslyEmailed + ' of these were already emailed by an earlier campaign');
  }

  // ── the senders ──
  let estimate = null;
  if (pool.length === 0) {
    add('senders', 'block', 'Choose at least one sender');
  } else {
    const rows = {};
    readRows_('Senders').forEach(function (s) { rows[s.email] = s; });
    const delegations = readRows_('Delegations', function (d) { return d.status === 'approved'; });
    pool.forEach(function (email) {
      const name = (rows[email] && rows[email].display_name) || email.split('@')[0];
      const st = senderState_(rows[email], now);
      const del = delegations.filter(function (d) { return d.delegator_email === email; })[0];
      if (email === actor && st.canSend) add('sender:' + email, 'ok', 'You\'re sending as yourself, so pressing Send is your approval');
      else if (st.canSend && del && del.approval_mode === 'blanket' && role !== 'member') add('sender:' + email, 'ok', name + ' has already said yes to sending');
      else if (st.canSend) add('sender:' + email, 'ok', name + ' will be asked to read and approve this first');
      else add('sender:' + email, 'ok', name + ' isn\'t set up yet — they\'ll get an invitation, and nothing goes out until they say yes');
    });
    if (input.listId) {
      estimate = estimateForSelection_(input.listId, pool);
      const finish = businessDayOffset_(now, Math.max(0, estimate.businessDays - 1));
      estimate.finishesOn = localDate_(finish);
      const capLines = estimate.perSender.map(function (p) { return p.email.split('@')[0] + ': ' + p.people + ' (' + p.businessDays + ' day' + (p.businessDays === 1 ? '' : 's') + ')'; });
      add('schedule', 'ok', 'Takes about ' + estimate.businessDays + ' working day' + (estimate.businessDays === 1 ? '' : 's') + ', finishing around ' + estimate.finishesOn
        + ' (each sender can send 10–20 a day while their account warms up) — ' + capLines.join(' · '));
      approvalWindowChecks_(estimate, rows, now).forEach(function (c) { add(c.id, c.level, c.text); });
    }
  }

  // ── how it goes out: facts, not options ──
  add('first5', 'ok', 'We send a few first (at least one from each sender), check them, then send the rest');
  add('window', 'ok', 'Emails go out 9am–5pm India time, on weekdays only');
  if (!ALLOW_MULTI_TOUCH) add('single', 'ok', 'One email per person from this campaign. A follow-up is a separate campaign you start on purpose — up to two per person, '
    + FOLLOWUP_MIN_DAYS + '+ days apart, only to people who haven\'t replied as far as we can tell');

  return { ok: !checks.some(function (c) { return c.level === 'block'; }), checks: checks, estimate: estimate, people: people };
}

/**
 * The days a sender approved are a hard stop: after them nothing goes out, whatever is still queued. One warning per sender whose
 * share of this list would run past their approval. Never blocks — part of a list going out is a choice someone may make.
 */
function approvalWindowChecks_(estimate, sendersByEmail, now) {
  const out = [];
  estimate.perSender.forEach(function (p) {
    const row = sendersByEmail[p.email];
    if (!row || !row.sends_expire_at || p.businessDays === 0) return;
    const theirFinish = businessDayOffset_(now, Math.max(0, p.businessDays - 1));
    if (theirFinish <= new Date(row.sends_expire_at)) return;
    out.push({ id: 'window:' + p.email, level: 'warn',
      text: (row.display_name || p.email.split('@')[0]) + '\'s approval ends ' + localDate_(new Date(row.sends_expire_at))
        + ' but their ' + p.people + ' people would take until ' + localDate_(theirFinish)
        + '. Whoever is left when it ends is not emailed until they approve more days.' });
  });
  return out;
}

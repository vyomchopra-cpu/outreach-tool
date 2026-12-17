/**
 * Mechanical gate a campaign must clear before it can leave draft. Every
 * check here is a hard block, not a lint suggestion — a campaign that fails
 * any of these cannot be launched, full stop (README hard rule: guards live
 * at the point of action, not only in the UI).
 */

// Small representative set, not exhaustive — a real spam-word list is a
// standing maintenance item, not a one-time build task.
const SPAM_PHRASES = [
  'act now', 'buy now', 'click here', 'limited time', 'guarantee', 'guaranteed',
  '100% free', 'risk-free', 'no cost', 'winner', 'cash bonus', 'cashback',
  'congratulations', 'as seen on', 'dear friend', 'urgent', 'this is not spam',
];

function countTagOccurrences_(html, tag) {
  const re = new RegExp('<' + tag + '(\\s|>)', 'gi');
  return (html.match(re) || []).length;
}

function countLinks_(html) {
  return (html.match(/<a\s+[^>]*href=/gi) || []).length;
}

/**
 * Which people have a blank where the email has a merge tag. Uses the same data the send uses
 * (mergeDataForRecipient_) and the same rule for "blank" (applyMerge_), so this can never pass
 * someone the send would then refuse. Returns { checked, people, fields: [{token,count}], examples: [email] }.
 */
function missingMergeValues_(campaign, recipients, extras) {
  const tokens = extractMergeTokens_([campaign.subject, campaign.preheader, campaign.body_source].join(' '));
  const perToken = {};
  const examples = [];
  let people = 0;
  recipients.forEach(function (r) {
    const data = mergeDataForRecipient_(r, extras);
    const blank = tokens.filter(function (t) {
      const v = data[t];
      return v === undefined || v === null || String(v).trim() === '';
    });
    if (!blank.length) return;
    people++;
    blank.forEach(function (t) { perToken[t] = (perToken[t] || 0) + 1; });
    if (examples.length < 3) examples.push(r.email);
  });
  return {
    checked: recipients.length, people: people, examples: examples,
    fields: Object.keys(perToken).map(function (t) { return { token: t, count: perToken[t] }; })
      .sort(function (a, b) { return b.count - a.count; }),
  };
}

/**
 * Runs every check for a campaign against a sample recipient (preview data)
 * standing in for a real one — same shape checks apply either way, since the
 * merge/size/link/image properties of the rendered output don't depend on
 * which recipient's values filled the tokens.
 */
/**
 * The stand-in person the message checks are run against, given the real people it will go to. The fixed "Sam" has
 * no custom columns, so an email using one ({{city}}) used to be refused as "a field this list doesn't have" even
 * when every person had it. Each custom column that anyone has a value for is filled in from the first such person.
 * Whether EVERYONE has a value is a separate check (missingMergeValues_).
 */
function preflightSample_(people) {
  const sample = { first_name: 'Sam', last_name: 'Prospect', company: 'Example Corp', title: 'VP Engineering', custom: {} };
  (people || []).forEach(function (p) {
    const custom = p.custom || {};
    Object.keys(custom).forEach(function (k) {
      if (sample.custom[k] === undefined && custom[k] !== null && String(custom[k]).trim() !== '') sample.custom[k] = custom[k];
    });
  });
  return sample;
}

function runPreflight_(campaign, people) {
  const checks = [];
  const fail = function (name, detail) { checks.push({ name: name, ok: false, detail: detail }); };
  const pass = function (name, detail) { checks.push({ name: name, ok: true, detail: detail }); };

  if (!campaign.sender_pool) {
    fail('sender_pool_assigned', 'Campaign has no sender assigned');
  } else {
    pass('sender_pool_assigned');
  }

  if (campaign.interval_minutes) {
    const interval = Number(campaign.interval_minutes);
    const win = campaignSendWindow_(campaign);
    const windowMinutes = (win.endHour - win.startHour) * 60;
    const perDay = slotsPerWindow_(interval, windowMinutes);
    // Not an error — the scheduler already rolls the overflow to the next
    // business day — but an admin asking for 60-minute spacing should be told
    // the campaign now spans a week rather than discovering it afterwards.
    checks.push({
      name: 'interval_capacity', ok: true, blocking: false,
      detail: interval + ' min spacing fits ' + perDay + ' send(s) per sender per day',
    });
    if (interval < AGENT_POLL_MINUTES) {
      checks.push({
        name: 'interval_below_poll_resolution', ok: false, blocking: false,
        detail: 'Interval of ' + interval + ' min is finer than the ' + AGENT_POLL_MINUTES
          + ' min agent poll — actual gaps will vary by up to ' + AGENT_POLL_MINUTES + ' min',
      });
    }
  }

  // The people this will go to: handed in by the Checks step (a saved list), or read here for a real campaign.
  const audience = people || (campaign.id ? readRows_('Recipients', function (r) {
    return r.campaign_id === campaign.id && ['queued', 'scheduled'].indexOf(r.status) !== -1;
  }) : []);
  const sample = preflightSample_(audience);
  // {{unsubscribe}} is supplied by the sending agent, not the recipient row.
  // Derived from the campaign's own sender pool so preflight validates against
  // the address that will really be sent (same helper the preview uses).
  const sampleExtras = previewExtrasForSenderPool_(campaign.sender_pool);
  let rendered = null;
  try {
    rendered = render_(campaign.body_source, sample, sampleExtras);
    applyMerge_(campaign.subject, mergeDataForRecipient_(sample, sampleExtras));
    pass('merge_tokens_resolve');
  } catch (e) {
    fail('merge_tokens_resolve', e.message);
  }

  // The sample above always has a first name and a company. Real people do not: a blank cell on row 150 would only
  // show up when that person's email failed to send, days in. So every person on the campaign is checked now.
  if (audience.length) {
    const gaps = missingMergeValues_(campaign, audience, sampleExtras);
    if (gaps.people > 0) {
      fail('merge_values_for_everyone', gaps.people + ' of ' + gaps.checked + ' people have nothing to fill in for '
        + gaps.fields.map(function (f) { return '{{' + f.token + '}} (' + f.count + ')'; }).join(', ')
        + '. First: ' + gaps.examples.join(', ') + '. Fill those cells in the list, or take the tag out of the email.');
    } else {
      pass('merge_values_for_everyone', gaps.checked + ' people checked');
    }
  }

  /**
   * A working unsubscribe path is a legal requirement (CAN-SPAM and friends),
   * and it matters more, not less, while automatic unsubscribe handling is
   * degraded: if the Gmail API is unavailable the agent cannot detect an
   * unsubscribe request itself, so the address in the footer is the only route
   * a recipient has. Blocking, never a warning.
   */
  if ((campaign.body_source || '').indexOf('{{unsubscribe}}') === -1) {
    fail('unsubscribe_present', 'Body must contain {{unsubscribe}} — it renders as the sending exec\'s opt-out address');
  } else {
    pass('unsubscribe_present');
  }

  // A template's [[fill-in]] must never reach a recipient. Blocking: this is
  // the single most embarrassing way for a first-touch email to go out.
  const leftover = String((campaign.subject || '') + ' ' + (campaign.preheader || '') + ' ' + (campaign.body_source || ''))
    .match(/\[\[[^\]]*\]\]/g);
  if (leftover) {
    fail('template_placeholders_filled', leftover.length + ' left to replace, e.g. ' + leftover[0]);
  } else {
    pass('template_placeholders_filled');
  }

  if (rendered) {
    if (rendered.bytes >= MAX_HTML_BYTES) {
      fail('under_size_limit', rendered.bytes + ' bytes >= ' + MAX_HTML_BYTES);
    } else {
      pass('under_size_limit', rendered.bytes + ' bytes');
    }

    const images = countTagOccurrences_(campaign.body_source, 'img');
    if (images > 0) {
      fail('no_images_first_touch', images + ' <img> tag(s) found — first-touch content must be image-free');
    } else {
      pass('no_images_first_touch');
    }

    const links = countLinks_(campaign.body_source);
    if (links > 1) {
      fail('link_limit', links + ' links found, max 1 for first-touch content');
    } else {
      pass('link_limit', links + ' link(s)');
    }

    if (rendered.text.trim().length === 0) {
      fail('plain_text_nonempty', 'Derived plain-text part is empty');
    } else {
      pass('plain_text_nonempty');
    }

    const lowerSubjectAndBody = (campaign.subject + ' ' + rendered.text).toLowerCase();
    const hits = SPAM_PHRASES.filter(function (p) { return lowerSubjectAndBody.indexOf(p) !== -1; });
    // Soft signal: flagged, not blocking — spam-word lists are heuristic and
    // false-positive prone (e.g. "guarantee" is fine in a product sentence).
    checks.push({ name: 'spam_word_lint', ok: hits.length === 0, detail: hits.join(', '), blocking: false });

    // Inbox-quality signals. Advisory: none of these is a rule, all are things
    // that move opens. The subject and preheader are most of what a recipient
    // sees before deciding, so they get the attention.
    const subject = String(campaign.subject || '');
    const subjectIssues = [];
    if (subject.length > 60) subjectIssues.push(subject.length + ' chars — phones cut it near 40');
    if (/!/.test(subject)) subjectIssues.push('exclamation mark');
    if (/\b[A-Z]{5,}\b/.test(subject)) subjectIssues.push('ALL-CAPS word');
    if (/^\s*(re|fw|fwd):/i.test(subject)) subjectIssues.push('fake reply/forward prefix');
    checks.push({ name: 'subject_quality', ok: subjectIssues.length === 0, detail: subjectIssues.join('; '), blocking: false });

    const preheader = String(campaign.preheader || '').trim();
    checks.push({
      name: 'preheader_present',
      ok: preheader.length > 0 && preheader.length <= 110,
      detail: !preheader ? 'no preheader — the inbox shows the first words of the body instead'
        : (preheader.length > 110 ? preheader.length + ' chars — clients show about 90–110' : ''),
      blocking: false,
    });

    const words = rendered.text.split(/\s+/).filter(Boolean).length;
    checks.push({
      name: 'body_length', ok: words <= 180, blocking: false,
      detail: words > 180 ? words + ' words — cold first-touch reads best under about 150' : words + ' words',
    });

    if (campaignTracking_(campaign).clicks) {
      checks.push({
        name: 'click_tracking_on', ok: false, blocking: false,
        detail: 'links will be rewritten through a redirect — fine if you need click data, but it can cost inbox placement (and so opens)',
      });
    }
  }

  // An admin may have allowed this one campaign through a named content rule (see preflightOverridable_).
  // The check still fails and still says why; it just no longer stops the send, and it is marked so every
  // screen can say an admin allowed it.
  const allowed = preflightOverrides_(campaign);
  checks.forEach(function (c) {
    if (c.ok === false && c.blocking !== false && allowed.indexOf(c.name) !== -1) { c.blocking = false; c.overridden = true; }
  });

  const blockingFailures = checks.filter(function (c) { return c.ok === false && c.blocking !== false; });
  return { ok: blockingFailures.length === 0, checks: checks };
}

/**
 * The content rules an admin may waive for one campaign, and no others. Both stay hard blocks for everyone
 * by default. Everything else (merge fields, leftover fill-in text, size, images, no sender) is never
 * waivable: those are mistakes, not judgement calls.
 */
function preflightOverridable_() {
  return ['unsubscribe_present', 'link_limit'];
}

/** Cleans a list (array or comma-separated cell) down to the rules that may be waived. */
function cleanPreflightOverrides_(value) {
  const names = Array.isArray(value) ? value : String(value || '').split(',');
  const ok = preflightOverridable_();
  return names.map(function (n) { return String(n).trim(); })
    .filter(function (n, i, all) { return ok.indexOf(n) !== -1 && all.indexOf(n) === i; });
}

/** Which rules an admin waived for this campaign (Campaigns.preflight_overrides). */
function preflightOverrides_(campaign) {
  return cleanPreflightOverrides_(campaign && campaign.preflight_overrides);
}

/** Called from the UI before enabling the seed-send / launch buttons. */
function checkPreflight(campaignId) {
  requireAdmin_();
  const campaign = getCampaign(campaignId);
  return runPreflight_(campaign);
}

/**
 * Scans the three Outreach/* labels for new messages and reports header-only
 * signals to central. This is the entire Tier B surface — format=metadata
 * with a fixed header allowlist, never a body or snippet field, so there is
 * no code path here that could pull message content even by accident.
 */

const SIGNAL_LABELS = [
  { name: 'Outreach/Replies', kind: 'reply' },
  { name: 'Outreach/Bounces', kind: 'bounce' },
  { name: 'Outreach/Unsubscribes', kind: 'unsubscribe' },
];

const SEEN_IDS_PROPERTY = 'SEEN_SIGNAL_IDS';
// An id takes 19 characters as JSON and PropertiesService allows 9KB per value.
// Over that the save throws, and every signal is reported again on every tick,
// which would count one bounce many times and trip the 3% halt.
const SEEN_IDS_MAX = 400;

const SIGNAL_SCAN_OK_PROPERTY = 'SIGNAL_SCAN_OK_AT';
const SIGNAL_SETUP_TRIED_PROPERTY = 'SIGNAL_SETUP_TRIED_AT';
const SIGNAL_ERROR_PROPERTY = 'SIGNAL_LAST_ERROR';
const SIGNAL_SCAN_FRESH_MS = 60 * 60 * 1000;
const SIGNAL_SETUP_RETRY_MS = 60 * 60 * 1000;

/** Header names are case-insensitive, and mail arrives with both "Message-ID" and "Message-Id". */
function extractHeader_(headers, name) {
  const wanted = name.toLowerCase();
  const h = (headers || []).find(function (x) { return String(x.name).toLowerCase() === wanted; });
  return h ? h.value : '';
}

/**
 * Can this sender's replies, bounces and opt-outs really be seen right now?
 *
 * "The Gmail API answers" is not enough. Without the labels and filters nothing
 * is ever sorted, so the count is zero whatever happens, and central would read
 * that as "no bounces" and release a campaign on it. So this needs all three:
 * the API, every label with its filter, and a scan that worked within the hour.
 *
 * Returns { ready, setUp, why }. Any doubt is ready:false.
 */
function signalsStatus_() {
  if (!gmailApiAvailable_()) return { ready: false, setUp: false, why: 'the Gmail API is not available' };
  let missing;
  try {
    const labels = signalLabelIds_();
    const filters = gmailFetch_('/settings/filters', 'get').filter;
    missing = signalFilterSpecs_().filter(function (s) {
      return !labels[s.label] || !hasFilterFor_(filters, s.criteria, labels[s.label]);
    }).map(function (s) { return s.label; });
  } catch (e) {
    return { ready: false, setUp: false, why: 'could not check the labels and filters: ' + e.message };
  }
  const props = userProps_();
  const lastError = props.getProperty(SIGNAL_ERROR_PROPERTY);
  const because = lastError ? ' (last error: ' + lastError + ')' : '';
  if (missing.length) {
    return { ready: false, setUp: false, why: 'label or filter missing for ' + missing.join(', ') + because };
  }
  const okAt = Number(props.getProperty(SIGNAL_SCAN_OK_PROPERTY) || 0);
  if (Date.now() - okAt > SIGNAL_SCAN_FRESH_MS) {
    return { ready: false, setUp: true, why: 'set up, but the inbox has not been checked in the last hour' + because };
  }
  return { ready: true, setUp: true, why: '' };
}

/** { label name: label id } for every label in this mailbox. */
function signalLabelIds_() {
  const out = {};
  (gmailFetch_('/labels', 'get').labels || []).forEach(function (l) { out[l.name] = l.id; });
  return out;
}

/**
 * One pass per tick: finish the setup if it is incomplete, then scan. This is
 * what sets up senders who approved before the Gmail API was on, since setup
 * otherwise runs only at approval. A failed setup (usually the sender has not
 * granted the label permission yet) is retried hourly, not every tick.
 */
function runSignals_() {
  if (!gmailApiAvailable_()) return;
  const props = userProps_();
  let setUp = signalsStatus_().setUp;
  if (!setUp && Date.now() - Number(props.getProperty(SIGNAL_SETUP_TRIED_PROPERTY) || 0) > SIGNAL_SETUP_RETRY_MS) {
    props.setProperty(SIGNAL_SETUP_TRIED_PROPERTY, String(Date.now()));
    try {
      ensureLabelsAndFilters_();
      setUp = true;
    } catch (e) {
      Logger.log('Label setup failed: ' + e.message);
      props.setProperty(SIGNAL_ERROR_PROPERTY, String(e.message).slice(0, 300));
    }
  }
  // Scan even if setup is incomplete: a label made by hand may still hold an opt-out.
  try {
    scanSignals_();
    props.setProperty(SIGNAL_SCAN_OK_PROPERTY, String(Date.now()));
    if (setUp) props.setProperty(SIGNAL_ERROR_PROPERTY, '');
  } catch (e) {
    Logger.log('scanSignals_ error: ' + e.message);
    props.setProperty(SIGNAL_ERROR_PROPERTY, String(e.message).slice(0, 300));
  }
}

/** "Jane Prospect <jane@acme.com>" -> "jane@acme.com". Falls back to the raw header if no angle brackets. */
function parseFromAddress_(fromHeader) {
  const m = (fromHeader || '').match(/<([^>]+)>/);
  return (m ? m[1] : fromHeader).trim().toLowerCase();
}

function scanSignals_() {
  const props = userProps_(); // seen-message IDs are from this exec's own mailbox
  const seen = JSON.parse(props.getProperty(SEEN_IDS_PROPERTY) || '[]');
  const seenSet = {};
  seen.forEach(function (id) { seenSet[id] = true; });

  const newSignals = [];
  const listed = {}; // in a label right now, so must not be forgotten when the list is trimmed
  const labelIds = signalLabelIds_();

  SIGNAL_LABELS.forEach(function (labelDef) {
    const labelId = labelIds[labelDef.name];
    if (!labelId) return;
    const list = gmailFetch_('/messages?labelIds=' + labelId + '&maxResults=25', 'get');
    (list.messages || []).forEach(function (m) {
      listed[m.id] = true;
      if (seenSet[m.id]) return;
      seenSet[m.id] = true;

      const meta = gmailFetch_(
        '/messages/' + m.id + '?format=metadata'
        + '&metadataHeaders=From&metadataHeaders=In-Reply-To&metadataHeaders=Message-ID',
        'get'
      );
      const headers = meta.payload && meta.payload.headers;
      newSignals.push({
        kind: labelDef.kind,
        gmail_message_id: m.id,
        in_reply_to: extractHeader_(headers, 'In-Reply-To'),
        from_header: parseFromAddress_(extractHeader_(headers, 'From')),
      });
    });
  });

  if (newSignals.length > 0) {
    callCentral_('reportSignals', [getMyEmail_(), getOrCreateSecret_(), newSignals]);
  }

  const capped = Object.keys(seenSet).filter(function (id) { return !listed[id]; })
    .concat(Object.keys(listed)).slice(-SEEN_IDS_MAX);
  props.setProperty(SEEN_IDS_PROPERTY, JSON.stringify(capped));
}

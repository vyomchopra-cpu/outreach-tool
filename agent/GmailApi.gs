/**
 * Thin wrapper over the Gmail REST API — deliberately not the built-in
 * high-level Gmail service (see README's hard rule against it, which pulls
 * full mailbox access). Every call authenticates with ScriptApp.getOAuthToken(),
 * scoped by appsscript.json to exactly gmail.send + gmail.settings.basic +
 * gmail.metadata + gmail.labels (create and list labels, nothing in a message).
 * There is no code path here that can read a message body.
 */

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

function gmailFetch_(path, method, payload) {
  const options = {
    method: method || 'get',
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    contentType: 'application/json',
    muteHttpExceptions: true,
  };
  if (payload) options.payload = JSON.stringify(payload);
  const response = UrlFetchApp.fetch(GMAIL_API_BASE + path, options);
  const code = response.getResponseCode();
  const body = response.getContentText() ? JSON.parse(response.getContentText()) : {};
  if (code >= 300) throw new Error('Gmail API ' + path + ' -> ' + code + ': ' + (body.error ? body.error.message : response.getContentText()));
  return body;
}

/**
 * Base64 of a string's UTF-8 bytes. Utilities.base64Encode(string) with no charset does NOT use UTF-8: every character
 * outside plain ASCII (· × • – ’ and the non-breaking space) comes out as "?", in the subject and in the body, while
 * the MIME part still says charset="UTF-8". Every text part of the message is encoded here, never with the bare call.
 */
function base64Utf8_(text) {
  return Utilities.base64Encode(String(text == null ? '' : text), Utilities.Charset.UTF_8);
}

/** Builds and sends one email. Returns the Gmail message id and RFC Message-ID header value. */
function sendMail_(opts) {
  const raw = buildMimeMessage_(opts, base64Utf8_, Utilities.getUuid);
  if (!mimeHasBothParts_(raw)) throw new Error('Refusing to send: MIME message is missing a multipart/alternative part (hard rule 5)');
  if (opts.attachment && !mimeHasAttachment_(raw, opts.attachment.name)) throw new Error('Refusing to send: the attached file did not make it into the message');
  const rawUrlSafe =Utilities.base64EncodeWebSafe(Utilities.newBlob(raw).getBytes()).replace(/=+$/, '');
  const sent = gmailFetch_('/messages/send', 'post', { raw: rawUrlSafe });
  return sent; // { id, threadId, labelIds } — id is the Gmail message id, not the RFC Message-ID
}

/** Fetches just the RFC Message-ID header for a just-sent message, needed to match future replies (In-Reply-To). */
function getRfcMessageId_(gmailMessageId) {
  const msg = gmailFetch_('/messages/' + gmailMessageId + '?format=metadata&metadataHeaders=Message-ID', 'get');
  return extractHeader_(msg.payload && msg.payload.headers, 'Message-ID');
}

// --- Labels & filters ---
// Creating a label needs gmail.labels: gmail.metadata can only list them, and
// gmail.settings.basic covers filters, not labels. Without it every sender's
// setup fails on the first label.

function getOrCreateLabelId_(name) {
  const existing = gmailFetch_('/labels', 'get');
  const found = (existing.labels || []).find(function (l) { return l.name === name; });
  if (found) return found.id;
  const created = gmailFetch_('/labels', 'post', {
    name: name, labelListVisibility: 'labelShow', messageListVisibility: 'show',
  });
  return created.id;
}

/** Is there already a filter with exactly these criteria that applies this label? */
function hasFilterFor_(filters, criteria, labelId) {
  return (filters || []).some(function (f) {
    const c = f.criteria || {};
    const keys = Object.keys(c).filter(function (k) { return c[k]; });
    return keys.length === Object.keys(criteria).length
      && keys.every(function (k) { return String(c[k]).trim().toLowerCase() === String(criteria[k]).toLowerCase(); })
      && ((f.action && f.action.addLabelIds) || []).indexOf(labelId) !== -1;
  });
}

function ensureFilter_(criteria, labelName, opts) {
  opts = opts || {};
  const labelId = getOrCreateLabelId_(labelName);
  const existing = gmailFetch_('/settings/filters', 'get');
  if (hasFilterFor_(existing.filter, criteria, labelId)) return;
  gmailFetch_('/settings/filters', 'post', {
    criteria: criteria,
    action: {
      addLabelIds: [labelId],
      removeLabelIds: opts.skipInbox ? ['INBOX'] : [],
    },
  });
}

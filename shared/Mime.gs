/**
 * Builds a multipart/alternative raw MIME message for the Gmail API's
 * messages.send `raw` field. Kept in shared/ (not agent/) because it's pure
 * string construction plus base64 — the same testability rationale as
 * shared/Renderer.gs. Encoding functions are injected so this runs both
 * inside Apps Script (via Utilities) and inside test/qa.mjs (via a Buffer stub).
 */

/**
 * A header value is one line. A line break inside it (a CSV cell with a quoted newline merged into the subject, a display
 * name with one in it) would start a NEW header — "Bcc: someone@else.com" — so every value is flattened here, at the one
 * place headers are written, whatever put the break there.
 */
function mimeHeaderValue_(text) {
  return String(text == null ? '' : text).replace(/[\r\n\u2028\u2029\u0085\u000b\u000c]+/g, ' ').trim();
}

/** One header line. Every header is built here, so a new one cannot forget to flatten its value. */
function mimeHeader_(name, value) {
  return name + ': ' + mimeHeaderValue_(value);
}

function mimeEncodeHeaderWord_(text, base64Fn) {
  // RFC 2047 — needed for any non-ASCII subject (e.g. a prospect's name with diacritics).
  if (/^[\x00-\x7F]*$/.test(text)) return text;
  return '=?UTF-8?B?' + base64Fn(text) + '?=';
}

/**
 * opts: { fromDisplayName, fromEmail, toEmail, replyTo, subject, html, text }
 * Returns the raw MIME string (not yet base64url-encoded — see buildGmailRawMessage_).
 */
function buildMimeMessage_(opts, base64Fn, uuidFn) {
  const boundary = 'mis_outreach_' + uuidFn().replace(/-/g, '');
  const subject = mimeEncodeHeaderWord_(mimeHeaderValue_(opts.subject), base64Fn);
  const att = opts.attachment || null;
  // With a file, the text and HTML pair sits inside an outer "mixed" envelope and the file follows it. Without one
  // the message is exactly what it always was.
  const outer = att ? 'mis_outreach_mixed_' + uuidFn().replace(/-/g, '') : '';
  const lines = [
    mimeHeader_('From', '"' + String(opts.fromDisplayName).replace(/"/g, '') + '" <' + opts.fromEmail + '>'),
    mimeHeader_('To', opts.toEmail),
    mimeHeader_('Reply-To', opts.replyTo),
    mimeHeader_('Subject', subject),
    'MIME-Version: 1.0',
  ].concat(att ? [
    'Content-Type: multipart/mixed; boundary="' + outer + '"',
    '',
    '--' + outer,
  ] : []).concat([
    'Content-Type: multipart/alternative; boundary="' + boundary + '"',
    '',
    '--' + boundary,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    base64Fn(opts.text),
    '',
    '--' + boundary,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    base64Fn(opts.html),
    '',
    '--' + boundary + '--',
    '',
  ]).concat(att ? mimeAttachmentPart_(att, outer, base64Fn) : []);
  return lines.join('\r\n');
}

/**
 * The file part and the closing line of the outer envelope. att: { name, mimeType, base64 }.
 * The name goes through the same header cleaning as everything else (no line breaks, so no smuggled headers), and a
 * name with accents is encoded. The content is cut into 76-character lines, which is what mail servers expect.
 */
function mimeAttachmentPart_(att, outerBoundary, base64Fn) {
  const clean = mimeHeaderValue_(att.name).replace(/["\\]/g, '');
  const name = /^[\x20-\x7e]*$/.test(clean) ? clean : mimeEncodeHeaderWord_(clean, base64Fn);
  const body = String(att.base64).replace(/\s+/g, '').match(/.{1,76}/g) || [];
  return [
    '--' + outerBoundary,
    'Content-Type: ' + mimeHeaderValue_(att.mimeType || 'application/octet-stream') + '; name="' + name + '"',
    'Content-Disposition: attachment; filename="' + name + '"',
    'Content-Transfer-Encoding: base64',
    '',
  ].concat(body).concat(['', '--' + outerBoundary + '--', '']);
}

/** True if the raw MIME carries a file part with this name. */
function mimeHasAttachment_(rawMime, name) {
  return /multipart\/mixed/i.test(rawMime) && rawMime.indexOf('Content-Disposition: attachment; filename="' + name + '"') !== -1;
}

/** True if the raw MIME actually contains both an HTML and a plain-text alternative part — README hard rule 5. */
function mimeHasBothParts_(rawMime) {
  return /Content-Type:\s*text\/plain/i.test(rawMime) && /Content-Type:\s*text\/html/i.test(rawMime)
    && /multipart\/alternative/i.test(rawMime);
}

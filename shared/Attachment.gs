/**
 * One file attached to a campaign.
 *
 * Where it lives, and why there: the file is kept in the central Sheet (tab `Attachments`), as text, cut into
 * pieces small enough for a cell. Not in Drive — the console can only READ Drive, the gateway and each sender's app
 * cannot touch Drive at all, and giving any of them that permission would send every sender back through Google's
 * consent screen. The Sheet is the one place all three already reach.
 *
 * How it travels: the console saves it when the campaign is started; a sender's app is told a job has an attachment
 * (name and size only), asks the gateway for the bytes once, and adds them to the email it builds. Test emails carry
 * it too, so what is checked is what is sent.
 *
 * The limits are deliberate. An attachment on a cold first email is one of the things spam filters weigh, and a file
 * that can run code is refused outright by Gmail. So: a short list of document and image types, and a size that keeps
 * the email small.
 */
const ATTACHMENT_MAX_BYTES = 2 * 1024 * 1024;
const ATTACHMENT_CHUNK_CHARS = 45000; // a Sheet cell holds 50,000 characters
const ATTACHMENT_CELL_PREFIX = 'b64:'; // base64 can start with "+" or "=", which a Sheet would read as a formula
const ATTACHMENT_TYPES = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  txt: 'text/plain',
  csv: 'text/csv',
};

function attachmentExtension_(name) {
  const m = String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/);
  return m ? m[1] : '';
}

/** The type is decided by the file's ending against our own list, never by what the browser claimed. */
function attachmentMimeType_(name) {
  return ATTACHMENT_TYPES[attachmentExtension_(name)] || '';
}

/** A name safe to put in a mail header and show on a screen: no path, no quotes, no line breaks, not endless. */
function attachmentCleanName_(name) {
  const base = String(name || '').replace(/[\r\n\t]/g, ' ').split(/[\\/]/).pop().replace(/["<>:|?*]/g, '').trim();
  return base.length > 120 ? base.slice(0, 110) + '.' + attachmentExtension_(base) : base;
}

function base64ByteLength_(base64) {
  const s = String(base64 || '');
  if (!s.length) return 0;
  const pad = s.slice(-2) === '==' ? 2 : (s.slice(-1) === '=' ? 1 : 0);
  return Math.floor(s.length * 3 / 4) - pad;
}

function attachmentSizeLabel_(bytes) {
  return bytes >= 1024 * 1024 ? (Math.round(bytes / (1024 * 1024) * 10) / 10) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB';
}

/** '' when the file may be attached; otherwise the reason, in words for the person who chose it. */
function attachmentProblem_(name, sizeBytes) {
  const clean = attachmentCleanName_(name);
  if (!clean) return 'The attachment has no file name.';
  if (!attachmentMimeType_(clean)) {
    return '"' + clean + '" can\'t be attached. Allowed: ' + Object.keys(ATTACHMENT_TYPES).join(', ') + '.';
  }
  if (!(Number(sizeBytes) > 0)) return '"' + clean + '" is empty.';
  if (Number(sizeBytes) > ATTACHMENT_MAX_BYTES) {
    return '"' + clean + '" is ' + attachmentSizeLabel_(Number(sizeBytes)) + '. The most that can be attached is ' + attachmentSizeLabel_(ATTACHMENT_MAX_BYTES) + ' — link to the file instead.';
  }
  return '';
}

/**
 * Name, type and size of a campaign's attachment, or null. Read from the campaign's own row (attachment_name,
 * attachment_bytes), so asking "does this campaign have one?" never touches the file itself.
 */
function attachmentMeta_(campaign) {
  const name = campaign && campaign.attachment_name ? String(campaign.attachment_name) : '';
  if (!name) return null;
  const bytes = Number(campaign.attachment_bytes) || 0;
  return { name: name, mimeType: attachmentMimeType_(name), sizeBytes: bytes, sizeLabel: attachmentSizeLabel_(bytes) };
}

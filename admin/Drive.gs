/**
 * Pulling a campaign request's contact list and email copy straight from the Drive links on the request form.
 *
 * This is the one place the console reads Drive, and it runs as the console's owner, so it can in principle read any
 * file the owner can see. Everything below exists to make "in principle" mean "only these files":
 *
 *   1. The file id is NEVER taken from the browser. A caller names a request and a position in that request's own links;
 *      the id is read out of the request row on the server. A member cannot point this at a file they typed in.
 *   2. A member may only use their own requests. An admin may use any.
 *   3. Only drive.google.com / docs.google.com links over https, and only these types: Excel, CSV, Google Sheet
 *      (first tab), HTML and Google Doc. Folders, slides, PDFs and everything else are refused with a plain reason.
 *   4. A size cap, so one oversized file cannot exhaust the run.
 *   5. Read-only scope (drive.readonly), and every read is written to the audit log with the file's id and name.
 *
 * When a file cannot be opened the answer says why in plain words and points at the fallback: download it and drop it
 * onto the screen, which needs no Drive permission at all.
 */
const DRIVE_MAX_BYTES = 8 * 1024 * 1024;
const DRIVE_MAX_LINKS = 8;
const DRIVE_MIME = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  sheet: 'application/vnd.google-apps.spreadsheet',
  doc: 'application/vnd.google-apps.document',
};

/**
 * A link -> { kind, id }. kind is 'file' (a Drive file whose type is learned from Drive), 'sheet', 'doc', 'folder',
 * 'unsupported' (slides, forms, drawings) or 'other' (not a Google link at all). Pure — no network.
 */
function parseDriveLink_(url) {
  const m = /^https:\/\/(drive|docs)\.google\.com\/([^?#]*)(?:\?([^#]*))?/i.exec(String(url || '').trim());
  if (!m) return { kind: 'other', id: '' };
  const host = m[1].toLowerCase();
  const path = m[2];
  const query = m[3] || '';
  if (/(^|\/)folders\//.test(path)) return { kind: 'folder', id: '' };
  let id = '';
  const inPath = /(?:^|\/)d\/([A-Za-z0-9_-]{20,})/.exec(path);
  if (inPath) id = inPath[1];
  if (!id) { const q = /(?:^|&)id=([A-Za-z0-9_-]{20,})/.exec(query); if (q) id = q[1]; }
  if (!id) return { kind: 'other', id: '' };
  if (host === 'docs') {
    if (/^spreadsheets\//.test(path)) return { kind: 'sheet', id: id };
    if (/^document\//.test(path)) return { kind: 'doc', id: id };
    return { kind: 'unsupported', id: '' };
  }
  return { kind: 'file', id: id };
}

/** What a Drive file is to us: 'xlsx' | 'csv' | 'sheet' | 'html' | 'doc', or '' if we do not read that type. */
function driveContentKind_(mimeType, name) {
  const mime = String(mimeType || '').toLowerCase();
  const file = String(name || '');
  if (mime === DRIVE_MIME.xlsx || (/\.xlsx$/i.test(file) && mime === 'application/octet-stream')) return 'xlsx';
  if (mime === DRIVE_MIME.sheet) return 'sheet';
  if (mime === DRIVE_MIME.doc) return 'doc';
  if (mime === 'text/html') return 'html';
  if (mime === 'text/csv' || (/\.(csv|txt)$/i.test(file) && (mime === 'text/plain' || mime === 'application/vnd.ms-excel'))) return 'csv';
  return '';
}

function driveApi_(pathAndQuery) {
  return UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + pathAndQuery, {
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true,
  });
}

/** { meta } or { error: 'noaccess' | 'trashed' | 'http' }. */
function driveMeta_(id) {
  const res = driveApi_(encodeURIComponent(id) + '?fields=id,name,mimeType,size,trashed&supportsAllDrives=true');
  const code = res.getResponseCode();
  if (code === 403 || code === 404) return { error: 'noaccess' };
  if (code !== 200) return { error: 'http' };
  const meta = JSON.parse(res.getContentText());
  return meta.trashed ? { error: 'trashed' } : { meta: meta };
}

const DRIVE_WHY = {
  noaccess: 'We can\'t open this file — it isn\'t shared with the account that runs this console. Ask the owner to share it, or download it and drop it in.',
  trashed: 'This file is in the bin. Restore it, or download a copy and drop it in.',
  http: 'Google Drive didn\'t answer properly just now. Try again, or download the file and drop it in.',
  folder: 'That\'s a folder. Open it, share the file itself, or download the file and drop it in.',
  unsupported: 'We can only read Excel, CSV, Google Sheets, HTML and Google Docs.',
  other: 'That isn\'t a Google Drive link, so it can\'t be opened from here. Download the file and drop it in.',
  type: 'We can only read Excel, CSV, Google Sheets, HTML and Google Docs — this is a different kind of file.',
  size: 'That file is over 8 MB — too big to read from here. Split it, or trim it and drop it in.',
};

/** The links on a request, as the server sees them: list files first, then email-copy files. */
function requestLinks_(request) {
  const out = [];
  (request.contactLinks || []).forEach(function (u) { out.push({ role: 'list', url: u }); });
  (request.copyLinks || []).forEach(function (u) { out.push({ role: 'copy', url: u }); });
  return out.slice(0, DRIVE_MAX_LINKS).map(function (l, i) { l.index = i; l.parsed = parseDriveLink_(l.url); return l; });
}

/** The request the caller may use: any for an admin, only their own for a member. */
function requestForPull_(actor, role, requestRef) {
  const ref = String(requestRef || '');
  const request = campaignRequests_().filter(function (r) { return r.ref === ref; })[0];
  if (!request) throw new Error('That request wasn\'t found.');
  if (role !== 'admin' && String(request.requesterEmail || '').toLowerCase() !== actor) throw new Error('That request isn\'t yours.');
  return request;
}

/** Looks at one link: what it is, whether we can use it for its role, and if not, why in plain words. */
function describeLink_(link) {
  const out = { index: link.index, role: link.role, url: /^https?:\/\//i.test(link.url) ? link.url : '', name: '', kind: '', usable: false, why: '' };
  const p = link.parsed;
  if (p.kind === 'folder' || p.kind === 'unsupported' || p.kind === 'other') { out.why = DRIVE_WHY[p.kind]; return out; }
  const found = driveMeta_(p.id);
  if (found.error) { out.why = DRIVE_WHY[found.error]; return out; }
  out.name = found.meta.name || '';
  out.kind = driveContentKind_(found.meta.mimeType, found.meta.name);
  if (!out.kind) { out.why = DRIVE_WHY.type; return out; }
  if (found.meta.size && Number(found.meta.size) > DRIVE_MAX_BYTES) { out.why = DRIVE_WHY.size; return out; }
  const listKinds = ['xlsx', 'csv', 'sheet'];
  const isListFile = listKinds.indexOf(out.kind) !== -1;
  if (link.role === 'list' && !isListFile) { out.why = 'This link is meant to be the contact list, but it\'s ' + (out.kind === 'html' ? 'an HTML file' : 'a document') + '.'; return out; }
  if (link.role === 'copy' && isListFile) { out.why = 'This link is meant to be the email, but it looks like a spreadsheet.'; return out; }
  out.usable = true;
  return out;
}

/** The file's content: base64 for Excel, text for everything else. Re-checks type and size — metadata can change between calls. */
function readDriveLink_(link) {
  const d = describeLink_(link);
  if (!d.usable) throw new Error(d.why);
  const id = encodeURIComponent(link.parsed.id);
  let res;
  if (d.kind === 'sheet') res = driveApi_(id + '/export?mimeType=' + encodeURIComponent('text/csv'));
  else if (d.kind === 'doc') res = driveApi_(id + '/export?mimeType=' + encodeURIComponent('text/html'));
  else res = driveApi_(id + '?alt=media&supportsAllDrives=true');
  const code = res.getResponseCode();
  if (code === 403 || code === 404) throw new Error(DRIVE_WHY.noaccess);
  if (code !== 200) throw new Error(DRIVE_WHY.http);
  if (d.kind === 'xlsx') {
    const bytes = res.getContent();
    if (bytes.length > DRIVE_MAX_BYTES) throw new Error(DRIVE_WHY.size);
    return { name: d.name, kind: d.kind, content: Utilities.base64Encode(bytes), bytes: bytes.length, fileId: link.parsed.id };
  }
  // UTF-8 named: an .html file served with no charset would otherwise be read in the wrong one, and · – ’ arrive broken.
  const text = res.getContentText('UTF-8');
  if (text.length > DRIVE_MAX_BYTES) throw new Error(DRIVE_WHY.size);
  return { name: d.name, kind: d.kind, content: text, bytes: text.length, fileId: link.parsed.id };
}

function pulledLink_(actor, role, requestRef, index, wantRole) {
  const request = requestForPull_(actor, role, requestRef);
  const link = requestLinks_(request)[Number(index)];
  if (!link) throw new Error('That request has no such link.');
  if (link.role !== wantRole) throw new Error('That link isn\'t the ' + (wantRole === 'list' ? 'contact list' : 'email copy') + '.');
  return { request: request, link: link };
}

// ───────────────────────────── public ─────────────────────────────

/** What each link on the request is and whether it can be used — shown before anyone presses anything. */
function inspectRequestLinks(requestRef) {
  const actor = requireMember_();
  const request = requestForPull_(actor, callerRole_(), requestRef);
  return { requester: request.requesterName || request.requesterEmail, links: requestLinks_(request).map(describeLink_) };
}

/** Reads the request's list file and saves it as a list, exactly as if its owner had dropped the file on the screen. */
function importListFromRequest(requestRef, index, listName) {
  const actor = requireMember_();
  const got = pulledLink_(actor, callerRole_(), requestRef, index, 'list');
  const file = readDriveLink_(got.link);
  const name = String(listName || '').trim() || (file.name.replace(/\.[^.]+$/, '') + ' — ' + new Date().toISOString().slice(0, 10));
  const info = contactFileInfo_(file.name, file.kind === 'xlsx' ? 'xlsx' : 'csv', file.content);
  const result = createListCore_(actor, name, info.csv, file.name);
  if (info.guessed) result.emailColumn = info.guessed;
  logEvent_(actor, 'admin_action', { detail: { action: 'drive_read', for: 'list', fileId: file.fileId, name: file.name, bytes: file.bytes, request: String(requestRef) } });
  return Object.assign({ fileName: file.name }, result);
}

/** Reads the request's email file and returns cleaned HTML, like uploading it; nothing is saved. */
function importCopyFromRequest(requestRef, index) {
  const actor = requireMember_();
  const got = pulledLink_(actor, callerRole_(), requestRef, index, 'copy');
  const file = readDriveLink_(got.link);
  if (file.content.length > HTML_UPLOAD_MAX_BYTES) {
    throw new Error('That email is ' + Math.round(file.content.length / 1000) + ' KB — over the ' + Math.round(HTML_UPLOAD_MAX_BYTES / 1000) + ' KB limit. Gmail clips mail at about 102 KB, so trim it first.');
  }
  logEvent_(actor, 'admin_action', { detail: { action: 'drive_read', for: 'copy', fileId: file.fileId, name: file.name, bytes: file.bytes, request: String(requestRef) } });
  return Object.assign({ fileName: file.name }, importEmailHtml_(file.content));
}

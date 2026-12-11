/**
 * Contact files dropped onto the console: CSV or Excel (.xlsx), turned into the CSV text the list
 * importer already understands, so a spreadsheet and a CSV go down exactly one path.
 *
 * Nothing here touches Drive: the file's bytes come from the person's own browser (a drag and
 * drop), so it needs no extra permission and a self-serve user can only ever add files they hold.
 */
const CONTACT_FILE_MAX_BYTES = 8 * 1024 * 1024;

/** Unzips an .xlsx held as base64 and returns its first sheet as CSV text. */
function xlsxBase64ToCsv_(base64) {
  const bytes = Utilities.base64Decode(base64);
  if (bytes.length > CONTACT_FILE_MAX_BYTES) throw new Error('That file is over ' + Math.round(CONTACT_FILE_MAX_BYTES / 1048576) + ' MB — split it into smaller lists.');
  let blobs;
  try { blobs = Utilities.unzip(Utilities.newBlob(bytes, 'application/zip', 'upload.xlsx')); }
  catch (e) { throw new Error('That does not look like a real Excel (.xlsx) file. Older .xls files must be saved as .xlsx or CSV first.'); }
  const parts = {};
  blobs.forEach(function (b) { const n = b.getName(); if (/\.(xml|rels)$/.test(n)) parts[n] = b.getDataAsString(); });
  const rows = xlsxFilesToRows_(parts);
  if (rows.length < 2) throw new Error('That sheet has no rows below the headings.');
  return rowsToCsv_(rows);
}

/**
 * Whatever was dropped -> CSV text. kind 'xlsx' carries base64; anything else is text.
 * The friendliest possible errors, because the person has no idea what a "header row" is.
 */
function contactFileToCsv_(fileName, kind, content) {
  const csv = kind === 'xlsx' ? xlsxBase64ToCsv_(content) : String(content || '');
  if (!csv.trim()) throw new Error('That file is empty.');
  const first = csv.split('\n')[0];
  const normalised = normalizeCsvRow_((function () { const o = {}; first.split(',').forEach(function (h) { o[h.replace(/^"|"$/g, '').trim()] = 'x'; }); return o; })());
  if (!normalised.email) {
    throw new Error('We could not find an email column in the first row of ' + (fileName || 'that file')
      + '. The first row should be headings such as Email, First Name, Company.');
  }
  return csv;
}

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
  blobs.forEach(function (b) { const n = b.getName(); if (/\.(xml|rels)$/.test(n)) parts[n] = b.getDataAsString('UTF-8'); });
  const rows = xlsxFilesToRows_(parts);
  if (rows.length < 2) throw new Error('That sheet has no rows below the headings.');
  return rowsToCsv_(rows);
}

/**
 * Whatever was dropped -> CSV text. kind 'xlsx' carries base64; anything else is text.
 * The friendliest possible errors, because the person has no idea what a "header row" is.
 */
function contactFileToCsv_(fileName, kind, content) {
  return contactFileInfo_(fileName, kind, content).csv;
}

/**
 * The same, plus which column we guessed was the email column (empty when a heading said so).
 *
 * Real exports are untidy, so before giving up this tries, in order: the heading row being a few lines down (a title
 * row above it), a semicolon- or tab-separated file, and — only when no heading names an email column — the single
 * column that is clearly full of email addresses. If two columns look like emails it refuses to guess.
 * A tidy comma-separated file with an Email heading is returned exactly as it came in.
 */
function contactFileInfo_(fileName, kind, content) {
  const csv = kind === 'xlsx' ? xlsxBase64ToCsv_(content) : String(content || '');
  if (!csv.trim()) throw new Error('That file is empty.');
  const delim = sniffCsvDelimiter_(csv);
  let rows = parseCsvRows_(csv, delim).filter(function (r) { return r.some(function (v) { return String(v).trim() !== ''; }); });
  const label = fileName || 'that file';
  const isEmailHeading = function (c) { return canonicalCsvColumn_(c) === 'email'; };

  let headingRow = -1;
  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    if (rows[i].some(isEmailHeading)) { headingRow = i; break; }
  }
  let guessed = '';
  if (headingRow === -1) {
    const heads = (rows[0] || []).map(function (h) { return String(h).trim(); });
    const body = rows.slice(1, 201);
    const likely = heads.map(function (name, c) {
      const values = body.map(function (r) { return String(r[c] === undefined ? '' : r[c]).trim(); }).filter(Boolean);
      const good = values.filter(isValidEmail_).length;
      return { name: name || ('column ' + (c + 1)), c: c, good: good, share: values.length ? good / values.length : 0 };
    }).filter(function (s) { return s.good > 0 && s.share >= 0.6; });
    if (likely.length > 1) {
      throw new Error('More than one column in ' + label + ' looks like email addresses (' + likely.map(function (s) { return s.name; }).join(', ')
        + '). Rename the one to use to "Email" and try again.');
    }
    if (likely.length === 0) {
      throw new Error('We could not find an email column in ' + label + '. The headings we found: ' + (heads.filter(Boolean).slice(0, 8).join(', ') || '(none)')
        + (heads.length > 8 ? ', …' : '') + '. Rename the column that holds the email addresses to "Email", or download the sample template to see the format.');
    }
    guessed = likely[0].name;
    rows[0][likely[0].c] = 'Email';
    headingRow = 0;
  }
  const untouched = headingRow === 0 && delim === ',' && !guessed;
  return { csv: untouched ? csv : rowsToCsv_(rows.slice(headingRow)), guessed: guessed };
}

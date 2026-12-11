/**
 * Reads the first sheet of an .xlsx workbook into rows of text.
 *
 * Why this exists: requests arrive with contact lists as Excel files, not CSVs, and the console's
 * only route into a list was a CSV upload — so every request began with "open it, Save As CSV,
 * upload". An .xlsx is a zip of XML; Apps Script can unzip and the XML is regular enough to read
 * without a parser, so a dropped Excel file now goes straight in.
 *
 * Pure: takes the unzipped parts as { 'xl/workbook.xml': '<xml…>', … } so the tests run it
 * on real workbook structure without Apps Script. The unzipping is in admin/Files.gs.
 *
 * Reads: shared strings (including rich text), inline strings, numbers, booleans; sparse rows
 * (missing cells are blank). Does not interpret dates (they stay as the number Excel stores) —
 * a contact list has no use for them. Only the FIRST sheet is read, and the first row must be the
 * headings, which the caller checks.
 */
function xmlUnescape_(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, function (m, h) { return String.fromCharCode(parseInt(h, 16)); })
    .replace(/&#(\d+);/g, function (m, d) { return String.fromCharCode(parseInt(d, 10)); })
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

/** The text of every <t> inside a fragment, joined — handles rich text, where one string is several runs. */
function xmlTextRuns_(fragment) {
  const out = [];
  const re = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
  let m;
  while ((m = re.exec(fragment)) !== null) out.push(xmlUnescape_(m[1]));
  return out.join('');
}

function xlsxColumnIndex_(cellRef) {
  const letters = String(cellRef).replace(/[0-9]/g, '').toUpperCase();
  let n = 0;
  for (let i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64);
  return n - 1;
}

function xlsxSharedStrings_(xml) {
  if (!xml) return [];
  const out = [];
  const re = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = re.exec(xml)) !== null) out.push(xmlTextRuns_(m[1]));
  return out;
}

/** Which part holds the first sheet: follow workbook.xml -> its relationship, falling back to sheet1.xml. */
function xlsxFirstSheetPath_(files) {
  const wb = files['xl/workbook.xml'];
  const rels = files['xl/_rels/workbook.xml.rels'];
  if (wb && rels) {
    const sheet = wb.match(/<sheet\b[^>]*\br:id="([^"]+)"/);
    if (sheet) {
      const rel = new RegExp('<Relationship\\b[^>]*\\bId="' + sheet[1] + '"[^>]*>').exec(rels)
        || new RegExp('<Relationship\\b[^>]*\\bTarget="[^"]*"[^>]*\\bId="' + sheet[1] + '"[^>]*>').exec(rels);
      const target = rel && /Target="([^"]+)"/.exec(rel[0]);
      if (target) {
        const t = target[1].replace(/^\/+/, '');
        const path = t.indexOf('xl/') === 0 ? t : 'xl/' + t;
        if (files[path]) return path;
      }
    }
  }
  const sheets = Object.keys(files).filter(function (n) { return /^xl\/worksheets\/sheet\d+\.xml$/.test(n); }).sort();
  return sheets[0] || '';
}

function xlsxFilesToRows_(files) {
  const path = xlsxFirstSheetPath_(files);
  if (!path) throw new Error('That Excel file has no sheet in it');
  const shared = xlsxSharedStrings_(files['xl/sharedStrings.xml']);
  const xml = files[path];
  const rows = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRe.exec(xml)) !== null) {
    const cells = [];
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    let next = 0;
    while ((cm = cellRe.exec(rm[1])) !== null) {
      const attrs = cm[1];
      const body = cm[2] || '';
      const ref = /\br="([A-Za-z]+\d+)"/.exec(attrs);
      const idx = ref ? xlsxColumnIndex_(ref[1]) : next;
      const type = (/\bt="([^"]+)"/.exec(attrs) || [])[1] || 'n';
      const v = /<v>([\s\S]*?)<\/v>/.exec(body);
      let value = '';
      if (type === 's') value = v ? (shared[parseInt(v[1], 10)] || '') : '';
      else if (type === 'inlineStr') value = xmlTextRuns_(body);
      else if (type === 'b') value = v ? (v[1] === '1' ? 'TRUE' : 'FALSE') : '';
      else value = v ? xmlUnescape_(v[1]) : '';
      while (cells.length < idx) cells.push('');
      cells[idx] = String(value).trim();
      next = idx + 1;
    }
    rows.push(cells);
  }
  return rows;
}

/** Rows of text -> CSV text, so a spreadsheet goes down exactly the same path as an uploaded CSV. */
function rowsToCsv_(rows) {
  const width = rows.reduce(function (m, r) { return Math.max(m, r.length); }, 0);
  return rows.map(function (r) {
    const cells = [];
    for (let i = 0; i < width; i++) {
      const v = r[i] === undefined ? '' : String(r[i]);
      cells.push(/[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v);
    }
    return cells.join(',');
  }).join('\n');
}

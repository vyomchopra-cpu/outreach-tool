/**
 * Minimal RFC4180-ish CSV parser — handles quoted fields, embedded commas,
 * and doubled-quote escaping, since company/title fields routinely contain
 * commas ("Acme, Inc."). No external dependency available inside Apps Script.
 */
function parseCsv_(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const s = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else { inQuotes = false; }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n') {
      row.push(field); field = '';
      rows.push(row); row = [];
    } else {
      field += c;
    }
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }

  if (rows.length === 0) return [];
  const headers = rows[0].map(function (h) { return h.trim(); });
  return rows.slice(1)
    .filter(function (r) { return r.some(function (v) { return v.trim() !== ''; }); })
    .map(function (r) {
      const obj = {};
      headers.forEach(function (h, i) { obj[h] = (r[i] || '').trim(); });
      return obj;
    });
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function isValidEmail_(email) {
  return typeof email === 'string' && EMAIL_RE.test(email.trim());
}

/**
 * Common spreadsheet headings -> the names the importer uses. People export
 * "Email", "First Name", "Company Name", "Job Title"; the importer wanted exactly
 * email / first_name / company / title, so a perfectly good list imported with
 * every row "invalid". Matching ignores case, spaces and punctuation.
 *
 * Deliberately short. A looser list ("role", "account", "first") would silently
 * remap a column someone meant as their own merge field.
 */
const CSV_HEADER_ALIASES = {
  email: ['email', 'emailaddress', 'workemail', 'businessemail', 'emailid'],
  first_name: ['firstname', 'givenname', 'fname'],
  last_name: ['lastname', 'surname', 'familyname', 'lname'],
  company: ['company', 'companyname', 'organization', 'organisation', 'accountname'],
  title: ['title', 'jobtitle', 'designation'],
  recipient_tz: ['recipienttz', 'recipienttimezone', 'timezone', 'tz'],
};

function canonicalCsvColumn_(header) {
  const key = String(header || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const names = Object.keys(CSV_HEADER_ALIASES);
  for (let i = 0; i < names.length; i++) {
    if (CSV_HEADER_ALIASES[names[i]].indexOf(key) !== -1) return names[i];
  }
  return String(header || '').trim();
}

/**
 * Adds the canonical names to a parsed row WITHOUT removing the original
 * headings, so a campaign that already uses {{{Company Name}}} as a merge field
 * keeps working. A canonical column the file already has is never overwritten.
 */
function normalizeCsvRow_(row) {
  const out = {};
  Object.keys(row).forEach(function (h) { out[h] = row[h]; });
  Object.keys(row).forEach(function (h) {
    const c = canonicalCsvColumn_(h);
    if (c !== h && (out[c] === undefined || out[c] === '')) out[c] = row[h];
  });
  return out;
}

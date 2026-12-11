/**
 * An in-memory stand-in for Google Sheets and the Apps Script services, so the
 * REAL admin code (Store.gs, Schedule.gs, Campaign.gs …) runs unmodified inside
 * a Node VM. Only admin/Store.gs touches SpreadsheetApp, which is exactly what
 * makes this possible: fake the sheet and everything above it is the real thing.
 *
 * Why it exists: test/qa.mjs used to check this code's SHAPE with regexes. A
 * regex cannot notice that a launch throws "senderRow is not defined" — v0.16.4
 * shipped that bug past 111 passing checks. Running the code does.
 *
 * Fidelity worth knowing about:
 *   - The script lock is NOT re-entrant (matching Apps Script, as far as the
 *     code's own comments say), so nested withLock_ fails here as it would live.
 *   - Operations are counted (opens, reads, writes, appends, lock acquisitions),
 *     so cost tests can assert "a fixed handful of calls, not one per row".
 *   - Sheets turns ISO strings into Dates on its own; this fake does not, which
 *     is fine because Store.gs normalises both back to strings on read.
 */
import { readFileSync, readdirSync } from 'fs';
import vm from 'vm';
import { randomUUID, createHash } from 'crypto';

export function createFakeApps(options = {}) {
  const stats = { opens: 0, reads: 0, writes: 0, appends: 0, locks: 0, mail: [] };
  const tables = new Map(); // tab name -> array of rows (row 0 = headers)
  const state = { user: options.user || 'vyom.chopra@moveinsync.com', lockHeld: false, cache: new Map(), props: new Map() };

  const sheetFor = (name) => {
    const rows = tables.get(name);
    const range = (r, c, nr = 1, nc = 1) => ({
      getValues() {
        stats.reads++;
        const out = [];
        for (let i = 0; i < nr; i++) {
          const row = rows[r - 1 + i] || [];
          out.push(Array.from({ length: nc }, (_, j) => (row[c - 1 + j] === undefined ? '' : row[c - 1 + j])));
        }
        return out;
      },
      setValues(values) {
        stats.writes++;
        values.forEach((vals, i) => {
          const idx = r - 1 + i;
          while (rows.length <= idx) rows.push([]);
          vals.forEach((v, j) => { rows[idx][c - 1 + j] = v; });
        });
      },
    });
    return {
      getLastRow: () => rows.length,
      getRange: range,
      getDataRange: () => ({ getValues() { stats.reads++; return rows.map((r) => r.slice()); } }),
      appendRow(arr) { stats.appends++; rows.push(arr.slice()); },
    };
  };
  const spreadsheet = {
    getSheetByName: (name) => (tables.has(name) ? sheetFor(name) : null),
    insertSheet(name) { tables.set(name, []); return sheetFor(name); },
  };

  const sandbox = {
    console,
    Logger: { log() {} },
    SpreadsheetApp: { openById() { stats.opens++; return spreadsheet; } },
    LockService: {
      getScriptLock: () => ({
        tryLock() { stats.locks++; if (state.lockHeld) return false; state.lockHeld = true; return true; },
        releaseLock() { state.lockHeld = false; },
      }),
    },
    CacheService: { getScriptCache: () => ({
      get: (k) => (state.cache.has(k) ? state.cache.get(k) : null),
      put: (k, v) => { state.cache.set(k, v); },
      remove: (k) => { state.cache.delete(k); },
    }) },
    PropertiesService: {
      getScriptProperties: () => ({ getProperty: (k) => state.props.get(k) ?? null, setProperty: (k, v) => { state.props.set(k, v); } }),
      getUserProperties: () => ({ getProperty: (k) => state.props.get('u:' + k) ?? null, setProperty: (k, v) => { state.props.set('u:' + k, v); } }),
    },
    Session: {
      getActiveUser: () => ({ getEmail: () => state.user }),
      getScriptTimeZone: () => 'Asia/Kolkata',
    },
    MailApp: {
      sendEmail(m) { stats.mail.push(m); },
      getRemainingDailyQuota: () => 1500,
    },
    UrlFetchApp: { fetch() { throw new Error('UrlFetchApp is not available in this fake — stub it in the test'); } },
    ScriptApp: { getProjectTriggers: () => [], newTrigger() { throw new Error('triggers are not simulated'); } },
    ContentService: { createTextOutput: (t) => ({ t, setMimeType() { return this; } }), MimeType: { TEXT: 'TEXT', JSON: 'JSON' } },
    HtmlService: { createHtmlOutput: (h) => ({ h }) },
    Utilities: {
      getUuid: () => randomUUID(),
      sleep() {},
      newBlob: (str) => ({ getBytes: () => Buffer.from(str, 'utf8') }),
      computeDigest: (_alg, s) => Array.from(createHash('sha256').update(String(s)).digest()).map((b) => (b > 127 ? b - 256 : b)),
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      formatDate(date, timeZone, pattern) {
        if (pattern !== "yyyy-MM-dd'T'HH:mm:ss") throw new Error('unsupported pattern in test fake: ' + pattern);
        const p = new Intl.DateTimeFormat('en-US', {
          timeZone, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', second: '2-digit',
        }).formatToParts(date).reduce((a, x) => { a[x.type] = x.value; return a; }, {});
        return `${p.year}-${p.month}-${p.day}T${p.hour === '24' ? '00' : p.hour}:${p.minute}:${p.second}`;
      },
    },
  };
  vm.createContext(sandbox);

  // One flat global scope, like an Apps Script project: shared first, then the project's own files.
  const files = (d) => readdirSync(d).filter((f) => f.endsWith('.gs')).sort().map((f) => `${d}/${f}`);
  const projectFiles = [...files('shared'), ...files('admin')];
  vm.runInContext(projectFiles.map((f) => readFileSync(f, 'utf8')).join('\n'), sandbox, { filename: 'admin-bundle.gs' });

  const api = {
    sandbox, stats, tables, state,
    /** Call any global function of the loaded bundle with plain-JS arguments. */
    call(name, ...args) {
      sandbox.__args = args;
      return vm.runInContext(`${name}(...__args)`, sandbox);
    },
    /** Evaluate an expression in the bundle's scope (reads top-level consts too). */
    eval: (code) => vm.runInContext(code, sandbox),
    /** Create every tab with its header row, exactly as the console's bootstrap does. */
    bootstrap() {
      const schema = api.eval('SCHEMA');
      Object.keys(schema).forEach((tab) => { tables.set(tab, [schema[tab].slice()]); });
    },
    /** Insert rows through the real Store (so encoding matches production). */
    insert(tab, rows) { rows.forEach((r) => api.call('appendRow_', tab, r)); },
    rows: (tab) => api.call('readRows_', tab),
    resetStats() { Object.assign(stats, { opens: 0, reads: 0, writes: 0, appends: 0, locks: 0 }); stats.mail.length = 0; },
  };
  return api;
}

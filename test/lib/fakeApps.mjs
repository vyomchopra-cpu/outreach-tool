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
import { unzipEntries } from './zip.mjs';

/** The order files were loaded in, for tests that want to assert on it. */
const api_loadOrder = [];

export function createFakeApps(options = {}) {
  const stats = { opens: 0, reads: 0, writes: 0, appends: 0, locks: 0, mail: [] };
  // options.tables lets two projects (the console and the gateway) work on ONE Sheet, as they do in production.
  const tables = options.tables || new Map(); // tab name -> array of rows (row 0 = headers)
  const state = { user: options.user || 'vyom.chopra@moveinsync.com', lockHeld: false, cache: new Map(), props: new Map(), triggers: [] };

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
    ScriptApp: {
      getProjectTriggers: () => state.triggers.map((fn) => ({ getHandlerFunction: () => fn })),
      getService: () => ({ getUrl: () => 'https://script.google.com/macros/s/ADMINTEST/exec' }),
      newTrigger: (fn) => { const b = { timeBased() { return b; }, everyMinutes() { return b; }, create() { state.triggers.push(fn); } }; return b; },
    },
    ContentService: { createTextOutput: (t) => ({ t, setMimeType() { return this; } }), MimeType: { TEXT: 'TEXT', JSON: 'JSON' } },
    HtmlService: { createHtmlOutput: (h) => ({ h, setXFrameOptionsMode() { return this; } }), XFrameOptionsMode: { ALLOWALL: 'ALLOWALL' } },
    Utilities: {
      getUuid: () => randomUUID(),
      sleep() {},
      newBlob: (data, _type, name) => {
        const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(Array.from(data, (b) => (b < 0 ? b + 256 : b)));
        return { getBytes: () => bytes, getName: () => name || '', getDataAsString: () => bytes.toString('utf8') };
      },
      // Like Apps Script: a string with no charset is NOT encoded as UTF-8 — anything outside ASCII becomes "?".
      base64Encode: (data, charset) => (typeof data === 'string'
        ? Buffer.from(charset === 'UTF_8' ? data : data.replace(/[^\x00-\x7f]/g, '?'), 'utf8').toString('base64')
        : Buffer.from(Array.from(data, (b) => (b < 0 ? b + 256 : b))).toString('base64')),
      Charset: { UTF_8: 'UTF_8', US_ASCII: 'US_ASCII' },
      base64Decode: (b64) => Array.from(Buffer.from(b64, 'base64'), (b) => (b > 127 ? b - 256 : b)),
      unzip: (blob) => unzipEntries(Buffer.from(blob.getBytes())).map((e) => ({
        getName: () => e.name, getDataAsString: () => e.data.toString('utf8'), getBytes: () => e.data,
      })),
      computeDigest: (_alg, s) => Array.from(createHash('sha256').update(String(s)).digest()).map((b) => (b > 127 ? b - 256 : b)),
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      formatDate(date, timeZone, pattern) {
        if (pattern === 'yyyy-MM-dd') return date.toISOString().slice(0, 10);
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

  // One flat global scope, like an Apps Script project — loaded in the order the files are
  // PUSHED, because that is the order top-level code runs in: `clasp push` lists a project's
  // files by path, case-insensitively, so admin/AutoCampaign.gs runs BEFORE shared/Config.gs
  // (the synced copy lives at admin/shared/Config.gs). A top-level constant that reads
  // another file's constant therefore fails on load in production even though it works if the
  // shared files are loaded first, which is what an earlier version of this harness did.
  const files = (d, prefix) => readdirSync(d).filter((f) => f.endsWith('.gs')).map((f) => ({ path: prefix + f, file: `${d}/${f}` }));
  // gateway/Store.gs is a generated copy of admin/Store.gs; use the canonical one at the same path.
  const project = options.project || 'admin';
  const own = project === 'gateway'
    ? [...files('gateway', '').filter((f) => f.path !== 'Store.gs'), { path: 'Store.gs', file: 'admin/Store.gs' }]
    : files(project, '');
  const projectFiles = [...own, ...files('shared', 'shared/')]
    .sort((x, y) => x.path.toLowerCase().localeCompare(y.path.toLowerCase()));
  api_loadOrder.push(...projectFiles.map((f) => f.path));
  vm.runInContext(projectFiles.map((f) => readFileSync(f.file, 'utf8')).join('\n'), sandbox, { filename: 'admin-bundle.gs' });

  const api = {
    sandbox, stats, tables, state, loadOrder: api_loadOrder,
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

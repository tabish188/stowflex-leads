// Runs apps-script/Code.gs end to end in Node with in-memory stand-ins for
// SpreadsheetApp, UrlFetchApp and friends, fetching REAL Google News RSS.
//   node tests/appscript.sim.test.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const crypto = require('crypto');

// ── Fake Google services ──
class Range {
  constructor(sh, r, c, nr, nc) { Object.assign(this, { sh, r, c, nr, nc }); }
  getValues() {
    const out = [];
    for (let i = 0; i < this.nr; i++) {
      const row = this.sh.data[this.r - 1 + i] || [];
      out.push(Array.from({ length: this.nc }, (_, j) => (row[this.c - 1 + j] === undefined ? '' : row[this.c - 1 + j])));
    }
    return out;
  }
  setValues(v) { v.forEach((row, i) => row.forEach((x, j) => this.sh.set(this.r + i, this.c + j, x))); return this; }
  setValue(x) { this.sh.set(this.r, this.c, x); return this; }
  setNumberFormat(f) { for (let i = 0; i < this.nr; i++) for (let j = 0; j < this.nc; j++) this.sh.fmt[(this.r + i) + ':' + (this.c + j)] = f; return this; }
  setFontWeight() { return this; }
  getValue() { return this.getValues()[0][0]; }
  setBackground() { return this; }
}
class Sheet {
  constructor(name) { this.name = name; this.data = []; this.hidden = false; this.fmt = {}; }
  set(r, c, v) { v = this.fmt[r + ':' + c] === '@' ? v : sheetsParse(v); while (this.data.length < r) this.data.push([]); const row = this.data[r - 1]; while (row.length < c) row.push(''); row[c - 1] = v; }
  getLastRow() { let n = this.data.length; while (n && this.data[n - 1].every((x) => x === '')) n--; return n; }
  getLastColumn() { return Math.max(0, ...this.data.map((r) => r.length)); }
  getRange(r, c, nr, nc) { return new Range(this, r, c, nr || 1, nc || 1); }
  getDataRange() { return new Range(this, 1, 1, this.getLastRow(), this.getLastColumn()); }
  appendRow(row) { const r = this.getLastRow() + 1; row.forEach((v, j) => this.set(r, j + 1, v)); }
  deleteRows(start, n) { this.data.splice(start - 1, n); }
  setFrozenRows() {}
  hideSheet() { this.hidden = true; }
}
// Like Google Sheets: text typed into a cell that isn't formatted as plain text
// becomes a date, a boolean or a number (times are the spreadsheet's, IST).
// Dates must come from the script's own sandbox so `instanceof Date` holds there.
const SheetDate = (iso) => new (vm.runInContext('Date', ctx))(iso);
function sheetsParse(v) {
  if (typeof v !== 'string') return v;
  if (v.charAt(0) === "'") return v.slice(1); // a leading apostrophe keeps text as typed
  let m;
  if ((m = v.match(/^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?$/))) return SheetDate(`${m[1]}-${m[2]}-${m[3]}T${m[4] || '00'}:${m[5] || '00'}:00+05:30`);
  if ((m = v.match(/^(\d{1,2})-(\d{1,2})$/)) && +m[1] <= 12) return SheetDate(`2026-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}T00:00:00+05:30`);
  if (v === 'TRUE' || v === 'FALSE') return v === 'TRUE';
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v;
}
const sheets = {};
const ss = {
  getSheetByName: (n) => sheets[n] || null,
  insertSheet: (n) => (sheets[n] = new Sheet(n)),
  getSheets: () => Object.values(sheets),
  deleteSheet: (s) => { delete sheets[s.name]; },
};
const props = {};
const cache = {};
const mails = [];
const triggers = [];
// Fake Gmail: sent threads, and replies the test adds to them.
const gmail = { sent: [], threads: {} };
const GmailApp = {
  createDraft: (to, subject, body, opts) => ({
    send: () => {
      const id = 'th' + (gmail.sent.length + 1);
      gmail.sent.push({ to, subject, body, opts, id });
      gmail.threads[id] = [{ getFrom: () => 'Owner <owner@example.test>', getPlainBody: () => body, getDate: () => new Date() }];
      return { getThread: () => ({ getId: () => id }) };
    },
  }),
  getThreadById: (id) => (gmail.threads[id] ? { getMessages: () => gmail.threads[id] } : null),
};
const fmt = (d, tz, f) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(d).map((x) => [x.type, x.value]));
  return f.replace('yyyy', p.year).replace('MM', p.month).replace('dd', p.day).replace('HH', p.hour).replace('mm', p.minute).replace('ss', p.second).replace(/^H$/, String(Number(p.hour))).replace(/^M$/, String(Number(p.month))).replace(/^d$/, String(Number(p.day)));
};
const resp = (url) => {
  const hit = cache[url];
  if (!hit) throw new Error('not prefetched: ' + url);
  return { getResponseCode: () => hit.status, getContentText: () => hit.text };
};
const ctx = {
  SpreadsheetApp: { getActive: () => ss },
  UrlFetchApp: { fetchAll: (reqs) => reqs.map((r) => resp(r.url)), fetch: (url) => resp(url) },
  Utilities: { formatDate: fmt, getUuid: () => crypto.randomUUID(), sleep: () => {} },
  PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] || null, setProperty: (k, v) => { props[k] = v; }, deleteProperty: (k) => { delete props[k]; } }) },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) },
  ContentService: { createTextOutput: (s) => ({ text: s, setMimeType() { return this; } }), MimeType: { JSON: 'json' } },
  ScriptApp: {
    getProjectTriggers: () => triggers.slice(), deleteTrigger: (t) => { triggers.splice(triggers.indexOf(t), 1); },
    newTrigger: (fn) => { const t = { timeBased: () => t, atHour: () => t, everyDays: () => t, everyHours: () => t, after: () => t, inTimezone: () => t, getHandlerFunction: () => fn, create: () => { triggers.push(t); return t; } }; return t; },
  },
  Session: { getEffectiveUser: () => ({ getEmail: () => 'owner@example.test' }) },
  MailApp: { sendEmail: (to, subject) => mails.push({ to, subject }) },
  GmailApp,
  Logger: { log: () => {} },
  console,
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'apps-script', 'Code.gs'), 'utf8'), ctx);
const post = (body) => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(body) } }).text);

(async () => {
  // Prefetch every search the day can run, so the synchronous fakes can serve them.
  const CITIES8 = '["Bangalore","Chennai","Hyderabad","Coimbatore","Mumbai","Pune","Delhi NCR","Kolkata"]';
  const queries = vm.runInContext('buildQueries(' + CITIES8 + ', 45).concat(buildQueries(' + CITIES8 + ', 45, EXTRA_QUERIES))', ctx);
  for (const q of queries) {
    const url = vm.runInContext('newsUrl', ctx)(q);
    await new Promise((ok) => setTimeout(ok, 1200));
    let r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (StowFlex lead research)' } });
    if (r.status === 429) { await new Promise((ok) => setTimeout(ok, 5000)); r = await fetch(url); }
    cache[url] = { status: r.status, text: await r.text() };
  }

  const token = ctx.setup();
  assert.ok(token && token.length >= 32, 'token issued');
  for (const t of ['Manufacturers', 'Distributors', 'E-commerce & D2C', 'Interested Leads', 'Daily Summary', 'Discovery History', 'Settings', '_Articles', 'Email Log']) {
    assert.ok(sheets[t], 'tab ' + t);
  }
  assert.ok(sheets._Articles.hidden, '_Articles hidden');

  assert.strictEqual(post({ token: 'wrong', action: 'data' }).error, 'Unauthorized');
  assert.match(post({ token, action: 'runBatch' }).error, /Approve/);

  // Hourly trigger does nothing before approval.
  ctx.hourlyDiscovery();
  assert.strictEqual(sheets['Discovery History'].getLastRow(), 1, 'nothing ran before approval');
  // Morning reminder goes to the owner.
  ctx.morningPrompt();
  assert.strictEqual(mails.length, 1);

  assert.ok(post({ token, action: 'approve' }).ok);
  const st = post({ token, action: 'data' });
  assert.ok(st.state.approvedToday, 'approval survives Sheets turning the date into a date');
  const setting = (k) => st.settings.find((r) => r.Key === k).Value;
  assert.strictEqual(setting('run_hours'), '9-19', 'run_hours read back as text');
  assert.strictEqual(setting('approval_required'), 'TRUE');
  assert.ok(!sheets.Settings.data.some((r) => Object.prototype.toString.call(r[1]) === '[object Date]'), 'settings stored as text after setup');
  ctx.morningPrompt();
  assert.strictEqual(mails.length, 1, 'no reminder once approved');

  const r1 = post({ token, action: 'runBatch' });
  assert.ok(r1.ok, JSON.stringify(r1));
  let data = post({ token, action: 'data' });
  const count = () => Object.values(post({ token, action: 'data' }).leads).reduce((n, t) => n + t.length, 0);
  const after1 = count();
  assert.strictEqual(data.state.cursor, 15);
  assert.strictEqual(data.state.totalSearches, 40, '8 cities x 5 searches');
  console.log('Batch 1:', r1.message);

  // Run the rest of the day; no company may appear twice.
  assert.ok(triggers.some((t) => t.getHandlerFunction() === 'contactSweep') || vm.runInContext('contactCandidates_().length', ctx) === 0, 'contacts continue in the background');
  // The hourly schedule runs the rest of the day; no company may appear twice.
  const scheduled = () => vm.runInContext('runBatch_("schedule")', ctx);
  let r;
  do { r = scheduled(); console.log('Batch:', r.message || r.error); } while (r.ok && !r.done);
  data = post({ token, action: 'data' });
  const all = Object.values(data.leads).flat();
  const names = all.map((l) => vm.runInContext('normalizeName', ctx)(l.Company));
  assert.strictEqual(new Set(names).size, names.length, 'no duplicate companies');
  assert.ok(all.every((l) => /^https?:\/\//.test(l['Evidence URL'])), 'every lead has an evidence URL');
  assert.ok(all.every((l) => l['Signal Type'] && l['Buying Signal']), 'every lead has a signal');
  assert.ok(all.length >= after1);
  assert.ok(scheduled().done, 'day finished');
  // A press after the day is done searches the extra list instead of doing nothing.
  const before = all.length;
  const extra = post({ token, action: 'runBatch' });
  assert.ok(extra.ok, JSON.stringify(extra));
  console.log('Extra press:', extra.message);
  assert.ok(Number(vm.runInContext('settings_()', ctx).extra_cursor) > 0, 'extra list advanced');
  assert.ok(count() >= before);
  ctx.contactSweep();
  assert.match(String(vm.runInContext('settings_()', ctx).contact_sweep), /companies left|All companies checked/);
  const fc = post({ token, action: 'findContacts' });
  assert.ok(fc.ok && /background|already been checked/.test(fc.message), JSON.stringify(fc));

  // A second day re-reads the same news: nothing new, nothing duplicated.
  vm.runInContext('setSetting_("cursor_date", "2000-01-01")', ctx);
  const beforeDay2 = count();
  do { r = scheduled(); } while (r.ok && !r.done);
  assert.strictEqual(count(), beforeDay2, 'same news again adds no lead');

  // Dashboard and bridge edits.
  const lead = all[0];
  assert.ok(post({ token, action: 'updateLead', leadId: lead['Lead ID'], fields: { 'Qualification': 'Qualified', 'Phone': '+91 98450 12345', 'Lead Score': 100 } }).ok);
  let again = Object.values(post({ token, action: 'data' }).leads).flat().find((l) => l['Lead ID'] === lead['Lead ID']);
  assert.strictEqual(again.Qualification, 'Qualified');
  assert.strictEqual(again.Phone, '+91 98450 12345', 'a typed phone stays text, not a formula');
  assert.notStrictEqual(again['Lead Score'], 100, 'dashboard cannot change the score');
  assert.ok(all.every((l) => !/^Large/.test(l['Company Size'])), 'large companies are skipped by default');

  // Prospect email: only on Send, once per address, inside the daily limit; replies recorded.
  const other = all[1];
  assert.match(post({ token, action: 'sendEmail', leadId: other['Lead ID'], to: 'not-an-email', subject: 's', body: 'b' }).error, /look right/);
  const sent = post({ token, action: 'sendEmail', leadId: other['Lead ID'], to: 'Buyer@Example.test', subject: 'Storage', body: 'Hello' });
  assert.ok(sent.ok, JSON.stringify(sent));
  assert.strictEqual(gmail.sent.length, 1);
  assert.match(gmail.sent[0].body, /reply "no"/, 'opt-out line added');
  assert.match(post({ token, action: 'sendEmail', leadId: other['Lead ID'], to: 'buyer@example.test', subject: 'Again', body: 'Hi' }).error, /already been emailed/);
  vm.runInContext('setSetting_("daily_send_limit", "1")', ctx);
  assert.match(post({ token, action: 'sendEmail', leadId: all[2]['Lead ID'], to: 'two@example.test', subject: 's', body: 'b' }).error, /limit of 1/);
  gmail.threads.th1.push({ getFrom: () => 'Buyer <buyer@example.test>', getPlainBody: () => 'Yes, send details.\nOn Mon, someone wrote:\n> Hello', getDate: () => new Date() });
  assert.match(post({ token, action: 'checkReplies' }).message, /^1 /);
  data = post({ token, action: 'data' });
  const replied = Object.values(data.leads).flat().find((l) => l['Lead ID'] === other['Lead ID']);
  assert.strictEqual(replied['Outreach Status'], 'Replied');
  assert.strictEqual(replied['Reply Snippet'], 'Yes, send details.');
  assert.strictEqual(data.emailLog[0].Status, 'Replied');
  assert.strictEqual(data.sending.sentToday, 1);
  assert.ok(post({ token, action: 'pauseSending' }).ok);
  assert.match(post({ token, action: 'sendEmail', leadId: all[3]['Lead ID'], to: 'three@example.test', subject: 's', body: 'b' }).error, /paused/);
  assert.ok(post({ token, action: 'bridgeUpdate', updates: [{ leadId: lead['Lead ID'], fields: { 'Website': 'https://example.in', 'Domain': 'https://www.Example.in/', 'Outreach Status': 'Interested' } }] }).ok);
  data = post({ token, action: 'data' });
  again = Object.values(data.leads).flat().find((l) => l['Lead ID'] === lead['Lead ID']);
  assert.strictEqual(again.Domain, 'example.in');
  assert.strictEqual(data.interested.length, 1, 'Interested lead copied to its tab');
  assert.ok(post({ token, action: 'pending' }).leads.every((l) => l['Lead ID'] !== lead['Lead ID'] || !l['Sellbird ID']));
  assert.strictEqual(post({ token, action: 'updateSetting', key: 'approved_date', value: 'x' }).ok, false, 'approval not editable as a setting');
  assert.ok(post({ token, action: 'pause' }).ok);
  assert.match(post({ token, action: 'runBatch' }).error, /paused/);

  const summary = data.summary[0];
  const bySeg = {};
  Object.entries(data.leads).forEach(([t, rows]) => { bySeg[t] = rows.length; });
  console.log('Leads per tab:', bySeg);
  console.log('Daily Summary:', summary);
  console.log('Discovery History rows:', data.history.length);
  assert.ok(all.every((l) => /news \+\d+/.test(l['Score Breakdown'])), 'every lead explains its score');
  // Start over: leads and read articles go, settings and the email log stay.
  vm.runInContext('resetLeads()', ctx);
  data = post({ token, action: 'data' });
  assert.strictEqual(Object.values(data.leads).flat().length, 0, 'all leads removed');
  assert.strictEqual(data.emailLog.length, 1, 'email log kept');
  assert.strictEqual(data.state.cursor, 0, 'today restarts');
  console.log('All Apps Script simulation checks passed.');
})().catch((e) => { console.error(e); process.exit(1); });

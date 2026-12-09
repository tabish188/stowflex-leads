/* StowFlex Lead Engine dashboard. Static: no keys in this file.
 * The Apps Script URL and token are typed in once and kept in localStorage. */
(function () {
  'use strict';

  const LEAD_TABS = ['Manufacturers', 'Distributors', 'E-commerce & D2C'];
  const LEAD_HEADERS = ['Lead ID', 'Company', 'Website', 'Domain', 'Segment', 'Industry', 'City',
    'Company Size', 'Buying Signal', 'Signal Type', 'Evidence URL', 'Evidence Date', 'Source',
    'Warehousing Need', 'StowFlex Service', 'Decision Maker', 'Title', 'Business Email', 'Email Status',
    'Lead Score', 'Qualification', 'Outreach Status', 'First Discovered', 'Last Signal Date',
    'Last Updated', 'Notes', 'Sellbird ID', 'Phone', 'Email Subject', 'Email Body', 'Sent At', 'Thread ID',
    'Replied At', 'Reply Snippet', 'Score Breakdown'];
  const QUALIFICATION = ['New', 'New Signal', 'Needs Review', 'Qualified', 'Rejected'];
  const OUTREACH = ['Not Contacted', 'Draft Ready', 'Sent', 'Replied', 'Interested', 'Not Interested', 'Bounced', 'Do Not Email'];
  const CITIES = ['Bangalore', 'Chennai', 'Hyderabad', 'Coimbatore', 'Mumbai', 'Pune', 'Delhi NCR', 'Kolkata'];
  const STORE = 'stowflex-dashboard';
  const DEMO = new URLSearchParams(location.search).has('demo');

  const $ = (sel) => document.querySelector(sel);
  const state = { cfg: load(), data: null, view: 'overview', filters: {}, sort: { key: 'Lead Score', dir: -1 } };

  // ── Utilities ──
  function load() { try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch (e) { return {}; } }
  function save() { localStorage.setItem(STORE, JSON.stringify(state.cfg)); }
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function safeUrl(u) { return /^https?:\/\//i.test(String(u || '')) ? String(u) : ''; }
  function link(url, text) {
    const u = safeUrl(url);
    return u ? '<a href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">' + esc(text || u) + '</a>' : esc(text || '');
  }
  function toast(msg) {
    const t = $('#toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 3500);
  }
  function today() { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date()); }
  function num(v) { const n = Number(v); return isNaN(n) ? 0 : n; }
  function pillClass(v) {
    if (/^(Qualified|Interested|verified|Replied|on site)$/i.test(v)) return 'good';
    if (/^(New Signal|Needs Review|risky|guess|Draft Ready|on site \(free mailbox\))$/i.test(v)) return 'warn';
    if (/^(Rejected|invalid|Not Interested|Bounced|Do Not Email)$/i.test(v)) return 'bad';
    return '';
  }
  function pill(v) { return v ? '<span class="pill ' + pillClass(v) + '">' + esc(v) + '</span>' : ''; }

  // ── API ──
  async function api(action, extra) {
    if (DEMO) return demoApi(action, extra || {});
    const res = await fetch(state.cfg.url, {
      method: 'POST',
      body: JSON.stringify(Object.assign({ token: state.cfg.token, action: action }, extra || {})),
    });
    if (!res.ok) throw new Error('The sheet answered HTTP ' + res.status);
    const out = await res.json();
    if (!out.ok) throw new Error(out.error || 'Request failed');
    return out;
  }
  async function demoApi(action, extra) {
    if (!state.demo) {
      const r = await fetch('demo-data.json');
      state.demo = await r.json();
    }
    const d = state.demo;
    if (action === 'data') return JSON.parse(JSON.stringify(d));
    if (action === 'approve') { d.state.approvedToday = true; return { ok: true, message: 'Demo: approved for today.' }; }
    if (action === 'pause') { d.state.paused = true; return { ok: true, message: 'Demo: paused.' }; }
    if (action === 'resume') { d.state.paused = false; return { ok: true, message: 'Demo: resumed.' }; }
    if (action === 'runBatch') return { ok: true, message: 'Demo mode: no searches are run.' };
    if (action === 'updateLead') {
      LEAD_TABS.forEach((t) => d.leads[t].forEach((r) => { if (r['Lead ID'] === extra.leadId) Object.assign(r, extra.fields); }));
      return { ok: true };
    }
    if (action === 'updateSetting') {
      d.settings.forEach((s) => { if (s.Key === extra.key) s.Value = extra.value; });
      return { ok: true };
    }
    if (action === 'sendEmail') return { ok: false, error: 'Demo mode: nothing is sent.' };
    if (/^(findContacts|checkReplies|pauseSending|resumeSending)$/.test(action)) return { ok: true, message: 'Demo mode: nothing changes.' };
    return { ok: false, error: 'Not in demo' };
  }

  async function refresh(quiet) {
    try {
      state.data = await api('data');
      render();
      if (!quiet) toast('Up to date');
    } catch (e) {
      if (/Unauthorized/.test(e.message)) { showConnect('The token was refused. Check it and connect again.'); return; }
      toast('Could not load: ' + e.message);
    }
  }

  async function act(action, extra, okMsg) {
    try {
      const out = await api(action, extra);
      toast(out.message || okMsg || 'Done');
      await refresh(true);
    } catch (e) { toast(e.message); }
  }

  // ── Data helpers ──
  function allLeads() {
    if (!state.data) return [];
    return LEAD_TABS.flatMap((t) => (state.data.leads[t] || []).map((r) => Object.assign({ _tab: t }, r)));
  }
  /** Has an email, not emailed yet, not rejected or blocked. */
  function readyToEmail(r) {
    return !!r['Business Email'] && !r['Sent At'] && r.Qualification !== 'Rejected' &&
      !/^(Sent|Replied|Interested|Not Interested|Bounced|Do Not Email)$/.test(r['Outreach Status']);
  }
  function leadsFor(view) {
    if (view === 'all') return allLeads();
    if (view === 'ready') return allLeads().filter(readyToEmail);
    return allLeads().filter((r) => r._tab === view);
  }

  // ── Rendering ──
  function render() {
    const d = state.data;
    if (!d) return;
    document.querySelectorAll('#nav a').forEach((a) => {
      a.classList.toggle('active', a.dataset.view === state.view);
      const v = a.dataset.view;
      let count = '';
      if (LEAD_TABS.includes(v)) count = (d.leads[v] || []).length;
      if (v === 'all') count = allLeads().length;
      if (v === 'ready') count = allLeads().filter(readyToEmail).length;
      if (v === 'interested') count = (d.interested || []).length;
      if (v === 'emails') count = (d.emailLog || []).length;
      a.innerHTML = esc(a.dataset.label) + (count !== '' ? ' <span class="count">' + count + '</span>' : '');
    });
    const st = d.state || {};
    $('#btn-approve').disabled = !!st.approvedToday;
    $('#btn-approve').textContent = st.approvedToday ? 'Approved for today' : 'Approve today';
    $('#btn-run').disabled = !st.approvedToday || st.paused;
    $('#btn-pause').textContent = st.paused ? 'Resume discovery' : 'Pause discovery';
    const progress = st.totalSearches ? Math.min(st.cursor, st.totalSearches) + ' of ' + st.totalSearches + ' searches done today' : '';
    $('#status-line').textContent = [st.paused ? 'Discovery paused' : (st.approvedToday ? 'Approved for ' + st.today : 'Waiting for today\'s approval'), progress, st.lastRun ? 'Last batch ' + st.lastRun : '', st.contactSweep || ''].filter(Boolean).join(' · ');
    const banner = $('#banner');
    banner.hidden = true;
    if (DEMO) { banner.hidden = false; banner.className = 'banner'; banner.textContent = 'Demo data from a real test sweep of Google News. Nothing you press here changes a sheet.'; }
    else if (!st.approvedToday && st.approvalRequired && !st.paused) { banner.hidden = false; banner.className = 'banner warn'; banner.textContent = 'Discovery runs only after you approve today. A prospect email goes only when you press Send on that lead.'; }
    $('#nav-foot').textContent = DEMO ? 'Demo mode' : 'Synced ' + (d.now || '');

    const titles = { overview: 'Overview', all: 'All prospects', ready: 'Ready to email', interested: 'Interested leads', emails: 'Emails', history: 'Discovery history', settings: 'Settings' };
    $('#view-title').textContent = titles[state.view] || state.view;
    const v = $('#view');
    if (state.view === 'overview') v.innerHTML = overview();
    else if (state.view === 'interested') v.innerHTML = simpleTable('interested', d.interested || [], ['Company', 'Segment', 'City', 'Contact', 'Email', 'Reply Summary', 'Reply Date', 'Next Step', 'Updated']);
    else if (state.view === 'history') v.innerHTML = simpleTable('history', (d.history || []).slice().reverse(), ['Time', 'Trigger', 'Segment', 'City', 'Articles', 'New', 'Duplicates', 'Status', 'Error', 'Query']);
    else if (state.view === 'settings') v.innerHTML = settingsView();
    else if (state.view === 'emails') v.innerHTML = emailsView();
    else v.innerHTML = leadView(state.view);
    bindView();
  }

  function overview() {
    const leads = allLeads();
    const t = today();
    const newToday = leads.filter((r) => String(r['First Discovered']).slice(0, 10) === t).length;
    const qualified = leads.filter((r) => r.Qualification === 'Qualified').length;
    const review = leads.filter((r) => /^(New|New Signal|Needs Review)$/.test(r.Qualification)).length;
    const withEmail = leads.filter((r) => r['Business Email']).length;
    const withPhone = leads.filter((r) => r.Phone).length;
    const withSite = leads.filter((r) => r.Website).length;
    const log = state.data.emailLog || [];
    const snd = state.data.sending || {};
    const replied = log.filter((r) => r.Status === 'Replied').length;
    const tiles = [
      ['Total prospects', leads.length, newToday + ' new today'],
      ['To review', review, 'New, New Signal, Needs Review'],
      ['Qualified', qualified, 'marked by you'],
      ['Emails found', withEmail, withSite + ' websites · ' + withPhone + ' phones'],
      ['Emails sent', log.length, (snd.sentToday || 0) + ' of ' + (snd.limit || 20) + ' today'],
      ['Replies', replied, (state.data.interested || []).length + ' interested'],
    ].map(([l, v, s]) => '<div class="tile"><div class="label">' + esc(l) + '</div><div class="value">' + esc(v) + '</div><div class="sub">' + esc(s) + '</div></div>').join('');

    const count = (key, order) => {
      const m = {};
      leads.forEach((r) => { const k = r[key] || 'Unknown'; m[k] = (m[k] || 0) + 1; });
      const keys = order ? order.filter((k) => m[k]).concat(Object.keys(m).filter((k) => !order.includes(k))) : Object.keys(m).sort((a, b) => m[b] - m[a]);
      return keys.map((k) => [k, m[k]]);
    };
    const hbars = (rows) => {
      if (!rows.length) return '<div class="empty">No leads yet</div>';
      const max = Math.max.apply(null, rows.map((r) => r[1]));
      return '<div class="hbars">' + rows.map(([k, n]) => '<div class="hbar" data-tip="' + esc(k + ': ' + n + ' leads') + '"><span>' + esc(k) + '</span><div class="track"><div class="fill" style="width:' + (100 * n / max).toFixed(1) + '%"></div></div><span class="num">' + n + '</span></div>').join('') + '</div>';
    };
    // Last 14 days of new leads, from Daily Summary.
    const summary = {};
    (state.data.summary || []).forEach((r) => { summary[String(r.Date).slice(0, 10)] = num(r['New Leads']); });
    const days = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date(Date.now() - i * 864e5);
      days.push(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d));
    }
    const maxDay = Math.max(1, ...days.map((d) => summary[d] || 0));
    const vbars = '<div class="vbars">' + days.map((d) => {
      const n = summary[d] || 0;
      return '<div class="col" data-tip="' + esc(d + ': ' + n + ' new leads') + '"><div class="bar" style="height:' + (100 * n / maxDay).toFixed(1) + '%"></div></div>';
    }).join('') + '</div><div class="vaxis">' + days.map((d, i) => '<span>' + (i % 2 === 0 ? esc(d.slice(8)) : '') + '</span>').join('') + '</div>';

    const top = leads.filter((r) => r.Qualification !== 'Rejected').sort((a, b) => num(b['Lead Score']) - num(a['Lead Score'])).slice(0, 8);
    const topRows = top.map((r) => '<tr class="clickable" data-lead="' + esc(r['Lead ID']) + '"><td class="num score">' + esc(r['Lead Score']) + '</td><td><strong>' + esc(r.Company) + '</strong><div class="sub">' + esc(r.Segment) + ' · ' + esc(r.City) + '</div></td><td class="signal">' + esc(r['Buying Signal']) + '<div class="sub">' + esc(r['Signal Type']) + ' · ' + esc(r['Evidence Date']) + '</div></td></tr>').join('');

    return '<div class="tiles">' + tiles + '</div>' +
      '<div class="grid2">' +
      '<div class="card"><h3>Prospects by segment</h3>' + hbars(count('Segment', ['Manufacturer', 'Distributor', 'E-commerce & D2C'])) + '</div>' +
      '<div class="card"><h3>Prospects by city</h3>' + hbars(count('City', CITIES)) + '</div>' +
      '<div class="card"><h3>New leads per day, last 14 days</h3>' + vbars + '</div>' +
      '<div class="card"><h3>Prospects by signal</h3>' + hbars(count('Signal Type')) + '</div>' +
      '</div>' +
      '<div class="card"><h3>Highest-scoring prospects</h3>' + (topRows ? '<div class="table-wrap"><table><tbody>' + topRows + '</tbody></table></div>' : '<div class="empty">No leads yet. Approve today and run a batch.</div>') + '</div>';
  }

  function filterLeads(rows) {
    const f = state.filters;
    const q = (f.q || '').toLowerCase();
    return rows.filter((r) => {
      if (q && !LEAD_HEADERS.some((h) => String(r[h] || '').toLowerCase().includes(q))) return false;
      if (f.city && r.City !== f.city) return false;
      if (f.signal && r['Signal Type'] !== f.signal) return false;
      if (f.qual && r.Qualification !== f.qual) return false;
      if (f.outreach && r['Outreach Status'] !== f.outreach) return false;
      if (f.email && r['Email Status'] !== f.email) return false;
      if (f.min && num(r['Lead Score']) < num(f.min)) return false;
      return true;
    }).sort((a, b) => {
      const k = state.sort.key;
      const av = k === 'Lead Score' ? num(a[k]) : String(a[k] || '');
      const bv = k === 'Lead Score' ? num(b[k]) : String(b[k] || '');
      return (av > bv ? 1 : av < bv ? -1 : 0) * state.sort.dir;
    });
  }

  function options(values, selected, blank) {
    return '<option value="">' + esc(blank) + '</option>' + values.map((v) => '<option' + (v === selected ? ' selected' : '') + '>' + esc(v) + '</option>').join('');
  }

  function leadView(view) {
    const rows = leadsFor(view);
    const f = state.filters;
    const uniq = (k) => Array.from(new Set(rows.map((r) => r[k]).filter(Boolean))).sort();
    const shown = filterLeads(rows);
    state.shown = shown;
    const filters = '<div class="filters">' +
      '<input type="search" id="f-q" placeholder="Search company, signal, contact…" value="' + esc(f.q || '') + '">' +
      '<select id="f-city">' + options(uniq('City'), f.city, 'All cities') + '</select>' +
      '<select id="f-signal">' + options(uniq('Signal Type'), f.signal, 'All signals') + '</select>' +
      '<select id="f-qual">' + options(QUALIFICATION, f.qual, 'Any qualification') + '</select>' +
      '<select id="f-outreach">' + options(OUTREACH, f.outreach, 'Any outreach') + '</select>' +
      '<select id="f-email">' + options(['on site', 'on site (free mailbox)', 'verified', 'bounced'], f.email, 'Any email') + '</select>' +
      '<input type="number" id="f-min" min="0" max="100" placeholder="Min score" value="' + esc(f.min || '') + '" style="width:100px">' +
      '<button class="btn" id="export">Export CSV (' + shown.length + ')</button>' +
      '</div>';
    const cols = [['Lead Score', 'Score'], ['Company', 'Company'], ['City', 'City'], ['Signal Type', 'Signal'], ['Buying Signal', 'Evidence'], ['StowFlex Service', 'Service'], ['Decision Maker', 'Contact'], ['Qualification', 'Qualification'], ['Outreach Status', 'Outreach']];
    if (view === 'all') cols.splice(2, 0, ['Segment', 'Segment']);
    const head = '<tr>' + cols.map(([k, l]) => '<th data-sort="' + esc(k) + '">' + esc(l) + (state.sort.key === k ? (state.sort.dir < 0 ? ' ↓' : ' ↑') : '') + '</th>').join('') + '</tr>';
    const body = shown.map((r) => '<tr class="clickable" data-lead="' + esc(r['Lead ID']) + '">' + cols.map(([k]) => {
      if (k === 'Lead Score') return '<td class="num score" title="' + esc(String(r['Score Breakdown'] || '').split(' · ').join(', ')) + '">' + esc(r[k]) + '</td>';
      if (k === 'Company') return '<td><strong>' + esc(r.Company) + '</strong><div class="sub">' + (r.Website ? link(r.Website, r.Domain || r.Website) : 'website not found yet') + ' · ' + esc(r.Industry) + '</div></td>';
      if (k === 'Buying Signal') return '<td class="signal">' + link(r['Evidence URL'], r['Buying Signal']) + '<div class="sub">' + esc(r.Source) + ' · ' + esc(r['Evidence Date']) + '</div></td>';
      if (k === 'Decision Maker') {
        const bits = [];
        if (r['Decision Maker']) bits.push(esc(r['Decision Maker']) + (r.Title ? '<div class="sub">' + esc(r.Title) + '</div>' : ''));
        if (r['Business Email']) bits.push('<div class="sub">' + esc(r['Business Email']) + '</div>');
        if (r.Phone) bits.push('<div class="sub">' + esc(r.Phone) + '</div>');
        return '<td>' + (bits.length ? bits.join('') : '<span class="muted">not found yet</span>') + '</td>';
      }
      if (k === 'Qualification' || k === 'Outreach Status') return '<td>' + pill(r[k]) + '</td>';
      return '<td>' + esc(r[k]) + '</td>';
    }).join('') + '</tr>').join('');
    return filters + '<div class="table-wrap">' + (shown.length ? '<table class="leads"><thead>' + head + '</thead><tbody>' + body + '</tbody></table>' : '<div class="empty">No prospects match.</div>') + '</div>';
  }

  function simpleTable(kind, rows, cols) {
    const q = (state.filters['q_' + kind] || '').toLowerCase();
    const shown = rows.filter((r) => !q || cols.some((c) => String(r[c] || '').toLowerCase().includes(q)));
    state.shown = shown; state.shownCols = cols;
    const body = shown.map((r) => '<tr>' + cols.map((c) => {
      if (c === 'Status' || c === 'Error') return '<td>' + (c === 'Status' ? pill(r[c] === 'ok' ? '' : r[c]) || esc(r[c]) : esc(r[c])) + '</td>';
      if (/^(Articles|New|Duplicates)$/.test(c)) return '<td class="num">' + esc(r[c]) + '</td>';
      if (c === 'Query') return '<td class="sub" style="max-width:420px">' + esc(r[c]) + '</td>';
      return '<td>' + esc(r[c]) + '</td>';
    }).join('') + '</tr>').join('');
    return '<div class="filters"><input type="search" id="f-simple" data-kind="' + esc(kind) + '" placeholder="Search…" value="' + esc(state.filters['q_' + kind] || '') + '"><button class="btn" id="export-simple">Export CSV (' + shown.length + ')</button></div>' +
      '<div class="table-wrap">' + (shown.length ? '<table><thead><tr>' + cols.map((c) => '<th>' + esc(c) + '</th>').join('') + '</tr></thead><tbody>' + body + '</tbody></table>' : '<div class="empty">Nothing here yet.</div>') + '</div>';
  }

  const EDITABLE = ['cities', 'queries_per_batch', 'lookback_days', 'run_hours', 'resurface_after_days', 'min_score_qualified', 'notify_email', 'dashboard_url',
    'target_size', 'enrich_per_batch', 'sender_name', 'email_signature', 'daily_send_limit'];
  function settingsView() {
    const rows = (state.data.settings || []).filter((s) => !/^cursor_/.test(s.Key));
    const body = rows.map((s) => {
      const editable = EDITABLE.includes(s.Key);
      return '<tr><td><strong>' + esc(s.Key) + '</strong><div class="sub">' + esc(s.Description) + '</div></td><td>' +
        (editable ? '<input data-setting="' + esc(s.Key) + '" value="' + esc(s.Value) + '" style="width:100%">' : esc(s.Value)) +
        '</td><td>' + (editable ? '<button class="btn small" data-save="' + esc(s.Key) + '">Save</button>' : '<span class="muted small">' + (/approv|paused/.test(s.Key) ? 'use the buttons above' : 'set in the sheet') + '</span>') + '</td></tr>';
    }).join('');
    return '<div class="card" style="margin-bottom:16px"><h3>Connection</h3><p class="muted">' + (DEMO ? 'Demo mode: not connected to a sheet.' : 'Connected to ' + esc((state.cfg.url || '').replace(/(macros\/s\/.{6}).*(\/exec)/, '$1…$2')) + '. The token is stored in this browser only.') + '</p><button class="btn" id="disconnect">' + (DEMO ? 'Leave demo' : 'Disconnect this browser') + '</button></div>' +
      '<div class="table-wrap"><table><thead><tr><th>Setting</th><th>Value</th><th></th></tr></thead><tbody>' + body + '</tbody></table></div>' +
      '<p class="muted small">All times are Asia/Kolkata. The approval and pause switches are the buttons at the top. Prospect emails go only when you press Send on a lead; pause sending on the Emails page.</p>';
  }

  // ── Emails page ──
  function emailsView() {
    const log = (state.data.emailLog || []).slice().reverse();
    const snd = state.data.sending || {};
    const n = (st) => log.filter((r) => r.Status === st).length;
    const tiles = [
      ['Sent today', (snd.sentToday || 0) + ' / ' + (snd.limit || 20), 'daily limit in Settings'],
      ['Sent in total', log.length, ''],
      ['Replied', n('Replied'), 'replies are checked every hour'],
      ['Bounced', n('Bounced'), 'address did not exist'],
    ].map(([l, v, sub]) => '<div class="tile"><div class="label">' + esc(l) + '</div><div class="value">' + esc(v) + '</div><div class="sub">' + esc(sub) + '</div></div>').join('');
    const q = (state.filters.q_emails || '').toLowerCase();
    const shown = log.filter((r) => !q || ['Company', 'To', 'Subject', 'Status', 'Reply Snippet'].some((c) => String(r[c] || '').toLowerCase().includes(q)));
    state.shown = shown; state.shownCols = ['Time', 'Company', 'To', 'Subject', 'Status', 'Replied At', 'Reply Snippet'];
    const body = shown.map((r) => '<tr class="clickable" data-lead="' + esc(r['Lead ID']) + '"><td>' + esc(r.Time) + '</td><td><strong>' + esc(r.Company) + '</strong></td><td>' + esc(r.To) + '</td><td>' + esc(r.Subject) + '</td><td>' + pill(r.Status) + '</td><td>' + esc(r['Replied At']) + '</td><td class="signal">' + esc(r['Reply Snippet']) + '</td></tr>').join('');
    return '<div class="tiles">' + tiles + '</div>' +
      (snd.paused ? '<div class="banner warn">Sending is paused. No prospect email can go out until you resume.</div>' : '') +
      '<div class="filters"><input type="search" id="f-simple" data-kind="emails" placeholder="Search emails…" value="' + esc(state.filters.q_emails || '') + '">' +
      '<button class="btn" id="e-check">Check replies now</button>' +
      '<button class="btn" id="e-pause">' + (snd.paused ? 'Resume sending' : 'Pause sending') + '</button>' +
      '<button class="btn" id="export-simple">Export CSV (' + shown.length + ')</button></div>' +
      '<div class="table-wrap">' + (shown.length ? '<table><thead><tr><th>Sent</th><th>Company</th><th>To</th><th>Subject</th><th>Status</th><th>Replied</th><th>Reply</th></tr></thead><tbody>' + body + '</tbody></table>' :
        '<div class="empty">No emails sent yet. Open a lead with an email address and press Send.</div>') + '</div>';
  }

  // ── Lead drawer ──
  function settingMap() {
    const m = {};
    (state.data.settings || []).forEach((r) => { m[r.Key] = r.Value; });
    return m;
  }
  /** A starting draft: their news, what that growth usually brings, StowFlex's three strongest points, one ask. Edit before sending. */
  function draftFor(r) {
    const set = settingMap();
    const first = String(r['Decision Maker'] || '').trim().split(/\s+/)[0];
    const seg = r.Segment || '';
    const load = /distribut/i.test(seg) ? 'more stock to hold and move to more customers'
      : /manufactur/i.test(seg) ? 'more raw material and finished goods to store and dispatch'
      : 'more orders to pack and ship, and more returns to handle';
    const subject = r['Email Subject'] || 'Warehousing for ' + r.Company + ' as you grow';
    const body = r['Email Body'] || [
      first ? 'Hi ' + first + ',' : 'Hi ' + r.Company + ' team,',
      '',
      'I came across the news that ' + String(r['Buying Signal'] || '').replace(/\s+-\s+[^-]+$/, '') + '. Congratulations!',
      '',
      'Growth like this usually means ' + load + (r.City ? ' around ' + r.City : '') + '. At StowFlex by StowNest we take that backend off your plate:',
      '',
      '- Warehouse space that scales up or down with your monthly demand',
      '- No security deposit and no long-term lock-in',
      '- Inventory, inward/outward and returns managed for you, with simple billing',
      '',
      'Would a quick 15-minute call this week be useful? I can share options and costs for ' + r.Company + '.',
      '',
      'Regards,',
      set.sender_name || '',
    ].join('\n').trim();
    return { subject: subject, body: body };
  }

  /** Why the lead has its score: one line per reason, with its points. */
  function scoreCard(r) {
    const parts = String(r['Score Breakdown'] || '').split(' · ').filter(Boolean).map((p) => {
      const m = /^(.*)\s([+-]\d+)$/.exec(p);
      return m ? [m[1], m[2]] : [p, ''];
    });
    const rows = parts.length
      ? parts.map((p) => '<div class="kv-line"><span>' + esc(p[0]) + '</span><span class="num' + (/^-/.test(p[1]) ? ' neg' : '') + '">' + esc(p[1]) + '</span></div>').join('')
      : '<p class="small muted">This lead was found before scores were explained.</p>';
    return '<div class="card"><h3>Score ' + esc(r['Lead Score']) + ' / 100</h3>' + rows +
      '<details class="small"><summary>How the score works</summary><div class="small muted" style="margin-top:8px;line-height:1.6">' +
      'Buying signal in the news: warehouse 35, new plant or unit 32, distribution 30, warehouse hiring 28, funding 22, expansion 20.<br>' +
      'How recent: up to 14 days +15, 30 days +10, 90 days +5.<br>' +
      'City named in the headline +10, only from the search +5.<br>' +
      'Small company or MSME in the news +10 (large companies are skipped). Clear industry +5.<br>' +
      'Found on its website later: website +5, email +10, phone +5, owner or founder named +5.<br>' +
      'Below ' + esc(settingMap().min_score_qualified || 40) + ' it is marked Needs Review.</div></details></div>';
  }

  /** What the agent found on the company's own site; editing is tucked away for corrections. */
  function contactCard(r) {
    const checked = /\[site-check \d{4}-\d{2}-\d{2}\]/.test(r.Notes || '');
    const line = (label, v, missing) => '<div class="kv-line"><span class="muted">' + label + '</span><span>' + (v ? v : '<span class="muted">' + missing + '</span>') + '</span></div>';
    const status = !checked && !r.Website
      ? '<p class="small muted">The agent hasn\'t checked this company yet. It does so after each hourly batch, or press Find contacts at the top.</p>'
      : '<p class="small muted">Found by the agent on the company\'s own website.' + (r['Decision Maker'] ? '' : ' The site names no owner or founder; the email goes to the company address.') + '</p>';
    return '<div class="card"><h3>Contact</h3>' +
      line('Person', r['Decision Maker'] ? esc(r['Decision Maker']) + (r.Title ? ' · ' + esc(r.Title) : '') : '', checked ? 'not named on the site' : 'not checked yet') +
      line('Email', r['Business Email'] ? esc(r['Business Email']) + ' ' + pill(r['Email Status']) : '', checked ? 'none published' : 'not checked yet') +
      line('Phone', esc(r.Phone), checked ? 'none published' : 'not checked yet') +
      line('Website', r.Website ? link(r.Website) : '', checked ? 'not found' : 'not checked yet') +
      status +
      '<details class="small"><summary>Correct something</summary><div class="grid-2" style="margin-top:10px">' +
      '<label>Person<input id="c-dm" value="' + esc(r['Decision Maker']) + '"></label>' +
      '<label>Title<input id="c-title" value="' + esc(r.Title) + '"></label>' +
      '<label>Email<input id="c-email" type="email" value="' + esc(r['Business Email']) + '"></label>' +
      '<label>Phone<input id="c-phone" value="' + esc(r.Phone) + '"></label>' +
      '<label class="span2">Website<input id="c-web" value="' + esc(r.Website) + '" placeholder="https://"></label></div>' +
      '<div class="row-actions"><button class="btn" id="c-save">Save</button></div></details></div>';
  }

  function openLead(id) {
    const r = allLeads().find((x) => x['Lead ID'] === id);
    if (!r) return;
    const fields = ['Segment', 'Industry', 'City', 'Company Size', 'Signal Type', 'Evidence Date', 'Source', 'Warehousing Need', 'StowFlex Service', 'Email Status', 'Lead Score', 'First Discovered', 'Last Updated', 'Lead ID'];
    const sentAlready = !!r['Sent At'];
    const blocked = /^(Not Interested|Do Not Email|Bounced)$/.test(r['Outreach Status']);
    const draft = draftFor(r);
    const snd = state.data.sending || {};
    let emailBox;
    if (sentAlready) {
      emailBox = '<div class="card"><h3>Email</h3><div class="small muted">Sent ' + esc(r['Sent At']) + ' to ' + esc(r['Business Email']) + '</div>' +
        '<div style="margin:6px 0"><strong>' + esc(r['Email Subject']) + '</strong></div><div class="pre small">' + esc(r['Email Body']) + '</div>' +
        (r['Replied At'] ? '<div class="card reply"><div class="small muted">Reply · ' + esc(r['Replied At']) + '</div>' + esc(r['Reply Snippet']) + '<div class="small muted" style="margin-top:6px">Read and answer it in Gmail.</div></div>' : '<div class="small muted" style="margin-top:8px">No reply yet. Replies are checked every hour.</div>') + '</div>';
    } else if (blocked) {
      emailBox = '<div class="card"><h3>Email</h3><p class="muted">This lead is marked ' + esc(r['Outreach Status']) + ', so it cannot be emailed.</p></div>';
    } else {
      emailBox = '<div class="card"><h3>Email</h3>' +
        '<label>To<input id="e-to" type="email" value="' + esc(r['Business Email']) + '" placeholder="No email found yet"></label>' +
        '<label style="margin-top:10px">Subject<input id="e-subject" value="' + esc(draft.subject) + '"></label>' +
        '<label style="margin-top:10px">Message<textarea id="e-body" rows="11">' + esc(draft.body) + '</textarea></label>' +
        '<p class="muted small">Sent from your Gmail. Your signature and a one-line "reply no and I won\'t write again" are added. ' + esc((snd.sentToday || 0) + ' of ' + (snd.limit || 20)) + ' sent today.</p>' +
        '<div class="row-actions"><button class="btn primary" id="e-send"' + (snd.paused ? ' disabled' : '') + '>Send email</button><button class="btn" id="e-save">Save draft</button></div></div>';
    }
    $('#drawer-body').innerHTML =
      '<h3 id="drawer-title">' + esc(r.Company) + '</h3>' +
      '<div class="muted">' + (r.Website ? link(r.Website) : 'Website not found yet') + '</div>' +
      '<div class="card" style="margin-top:16px"><div class="small muted">Buying signal</div><div style="margin:4px 0 6px">' + esc(r['Buying Signal']) + '</div>' + link(r['Evidence URL'], 'Open the evidence') + '</div>' +
      scoreCard(r) +
      contactCard(r) +
      emailBox +
      '<dl class="kv">' + fields.map((f) => '<dt>' + esc(f) + '</dt><dd>' + (f === 'Email Status' ? pill(r[f]) : esc(r[f])) + '</dd>').join('') + '</dl>' +
      '<label>Qualification<select id="d-qual">' + QUALIFICATION.map((q) => '<option' + (q === r.Qualification ? ' selected' : '') + '>' + esc(q) + '</option>').join('') + '</select></label>' +
      '<label style="margin-top:10px">Outreach status<select id="d-out">' + OUTREACH.map((q) => '<option' + (q === r['Outreach Status'] ? ' selected' : '') + '>' + esc(q) + '</option>').join('') + '</select></label>' +
      '<label style="margin-top:10px">Notes<textarea id="d-notes">' + esc(r.Notes) + '</textarea></label>' +
      '<div class="row-actions"><button class="btn primary" id="d-save">Save</button><button class="btn" id="d-qualify">Mark qualified</button><button class="btn" id="d-reject">Reject</button></div>' +
      '<p class="muted small">Marking a lead Interested adds it to Interested leads.</p>';
    $('#drawer').hidden = false;
    const saveWith = (fields, msg) => act('updateLead', { leadId: id, fields: fields }, msg || 'Saved').then(() => { $('#drawer').hidden = true; });
    $('#d-save').onclick = () => saveWith({ 'Qualification': $('#d-qual').value, 'Outreach Status': $('#d-out').value, 'Notes': $('#d-notes').value });
    $('#d-qualify').onclick = () => saveWith({ 'Qualification': 'Qualified' });
    $('#d-reject').onclick = () => saveWith({ 'Qualification': 'Rejected' });
    $('#c-save').onclick = () => {
      const web = $('#c-web').value.trim();
      saveWith({ 'Decision Maker': $('#c-dm').value.trim(), 'Title': $('#c-title').value.trim(), 'Business Email': $('#c-email').value.trim(), 'Phone': $('#c-phone').value.trim(), 'Website': web && !/^https?:\/\//i.test(web) ? 'https://' + web : web }, 'Contact saved');
    };
    if ($('#e-save')) {
      $('#e-save').onclick = () => saveWith({ 'Email Subject': $('#e-subject').value, 'Email Body': $('#e-body').value, 'Outreach Status': r['Outreach Status'] === 'Not Contacted' ? 'Draft Ready' : r['Outreach Status'] }, 'Draft saved');
      $('#e-send').onclick = async () => {
        const to = $('#e-to').value.trim();
        if (!to) { toast('Add an email address first.'); return; }
        if (!confirm('Send this email to ' + to + ' now, from your Gmail?')) return;
        const btn = $('#e-send'); btn.disabled = true; btn.textContent = 'Sending…';
        try {
          const out = await api('sendEmail', { leadId: id, to: to, subject: $('#e-subject').value, body: $('#e-body').value });
          toast(out.message || 'Sent');
          $('#drawer').hidden = true;
          await refresh(true);
        } catch (e) { toast(e.message); btn.disabled = false; btn.textContent = 'Send email'; }
      };
    }
  }

  // ── CSV ──
  function csvCell(v) {
    let s = String(v == null ? '' : v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // never a formula in a spreadsheet
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function download(name, cols, rows) {
    const text = '﻿' + [cols.join(',')].concat(rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))).join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    a.download = name + '-' + today() + '.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ── Events ──
  function bindView() {
    const v = $('#view');
    v.querySelectorAll('[data-lead]').forEach((tr) => { tr.onclick = (e) => { if (e.target.closest('a')) return; openLead(tr.dataset.lead); }; });
    v.querySelectorAll('th[data-sort]').forEach((th) => {
      th.onclick = () => {
        const k = th.dataset.sort;
        state.sort = state.sort.key === k ? { key: k, dir: -state.sort.dir } : { key: k, dir: k === 'Lead Score' ? -1 : 1 };
        render();
      };
    });
    const bindFilter = (id, key) => {
      const el = $(id);
      if (!el) return;
      el.oninput = () => {
        state.filters[key] = el.value;
        const pos = el.selectionStart;
        render();
        const again = $(id);
        if (again && again.type === 'search') { again.focus(); try { again.setSelectionRange(pos, pos); } catch (e) { /* number inputs */ } }
      };
    };
    [['#f-q', 'q'], ['#f-city', 'city'], ['#f-signal', 'signal'], ['#f-qual', 'qual'], ['#f-outreach', 'outreach'], ['#f-email', 'email'], ['#f-min', 'min']].forEach(([id, k]) => bindFilter(id, k));
    const simple = $('#f-simple');
    if (simple) bindFilter('#f-simple', 'q_' + simple.dataset.kind);
    const ex = $('#export');
    if (ex) ex.onclick = () => download('stowflex-' + (state.view === 'all' ? 'all-prospects' : state.view.toLowerCase().replace(/[^a-z]+/g, '-')), LEAD_HEADERS, state.shown);
    const exs = $('#export-simple');
    if (exs) exs.onclick = () => download('stowflex-' + state.view, state.shownCols, state.shown);
    v.querySelectorAll('[data-save]').forEach((b) => {
      b.onclick = () => act('updateSetting', { key: b.dataset.save, value: v.querySelector('[data-setting="' + b.dataset.save + '"]').value }, 'Setting saved');
    });
    const chk = $('#e-check');
    if (chk) chk.onclick = () => { chk.disabled = true; chk.textContent = 'Checking…'; act('checkReplies'); };
    const ps = $('#e-pause');
    if (ps) ps.onclick = () => act(state.data.sending && state.data.sending.paused ? 'resumeSending' : 'pauseSending');
    const dc = $('#disconnect');
    if (dc) dc.onclick = () => {
      if (DEMO) { location.href = location.pathname; return; }
      state.cfg = {}; save(); location.reload();
    };
    v.querySelectorAll('[data-tip]').forEach((el) => {
      el.onmousemove = (e) => { const t = $('#tip'); t.textContent = el.dataset.tip; t.hidden = false; t.style.left = (e.clientX + 12) + 'px'; t.style.top = (e.clientY + 12) + 'px'; };
      el.onmouseleave = () => { $('#tip').hidden = true; };
    });
  }

  function showConnect(err) {
    $('#app').hidden = true; $('#connect').hidden = false;
    $('#api-url').value = state.cfg.url || '';
    const e = $('#connect-error'); e.hidden = !err; e.textContent = err || '';
  }

  function start() {
    document.querySelectorAll('#nav a').forEach((a) => { a.dataset.label = a.textContent; a.onclick = () => { state.view = a.dataset.view; state.filters = {}; render(); }; });
    $('#btn-approve').onclick = () => act('approve');
    $('#btn-run').onclick = (e) => { e.target.disabled = true; e.target.textContent = 'Searching… (up to 3 min)'; act('runBatch').finally(() => { e.target.textContent = 'Run a batch now'; }); };
    $('#btn-pause').onclick = () => act(state.data && state.data.state.paused ? 'resume' : 'pause');
    $('#btn-refresh').onclick = () => refresh();
    $('#btn-contacts').onclick = (e) => { e.target.disabled = true; e.target.textContent = 'Starting…'; act('findContacts').finally(() => { e.target.disabled = false; e.target.textContent = 'Find contacts'; }); };
    $('#drawer-close').onclick = () => { $('#drawer').hidden = true; };
    $('#drawer').onclick = (e) => { if (e.target.id === 'drawer') $('#drawer').hidden = true; };
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#drawer').hidden = true; });
    $('#connect-form').onsubmit = async (e) => {
      e.preventDefault();
      state.cfg = { url: $('#api-url').value.trim(), token: $('#api-token').value.trim() };
      if (!/^https:\/\/script\.google(usercontent)?\.com\//.test(state.cfg.url)) { showConnect('That is not an Apps Script web app URL.'); return; }
      try {
        state.data = await api('data');
        save();
        $('#connect').hidden = true; $('#app').hidden = false; render();
      } catch (err) { showConnect('Could not connect: ' + err.message); }
    };
    if (DEMO || (state.cfg.url && state.cfg.token)) {
      $('#app').hidden = false;
      refresh(true);
    } else {
      showConnect();
    }
  }
  start();
})();

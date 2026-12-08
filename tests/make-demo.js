// Builds docs/demo-data.json from tests/live-sample.json (a real sweep of Google News),
// shaped like the Apps Script "data" response, so the dashboard can be tried without a sheet.
const fs = require('fs');
const path = require('path');
const leads = JSON.parse(fs.readFileSync(path.join(__dirname, 'live-sample.json'), 'utf8'));
const tab = { 'Manufacturer': 'Manufacturers', 'Distributor': 'Distributors', 'E-commerce & D2C': 'E-commerce & D2C' };
const ist = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
const now = new Date();
const today = ist(now);
const out = { 'Manufacturers': [], 'Distributors': [], 'E-commerce & D2C': [] };
leads.forEach((l, i) => {
  const ev = l.evidenceDate ? ist(new Date(l.evidenceDate)) : '';
  out[tab[l.segment]].push({
    'Lead ID': 'SF-DEMO-' + String(i + 1).padStart(3, '0'), 'Company': l.company, 'Website': '', 'Domain': '',
    'Segment': l.segment, 'Industry': l.industry, 'City': l.city, 'Company Size': '',
    'Buying Signal': l.headline, 'Signal Type': l.signalType, 'Evidence URL': l.evidenceUrl, 'Evidence Date': ev,
    'Source': l.source, 'Warehousing Need': l.need, 'StowFlex Service': l.service,
    'Decision Maker': '', 'Title': '', 'Business Email': '', 'Email Status': '',
    'Lead Score': l.score, 'Qualification': l.score >= 40 ? 'New' : 'Needs Review', 'Outreach Status': 'Not Contacted',
    'First Discovered': today + ' 10:00', 'Last Signal Date': ev, 'Last Updated': today + ' 10:00', 'Notes': '', 'Sellbird ID': '',
  });
});
const count = (s) => leads.filter((l) => l.segment === s).length;
const data = {
  ok: true, now: today + ' 10:05', leads: out, interested: [],
  summary: [{ 'Date': today, 'Approved At': today + ' 09:02', 'Searches': 35, 'Articles Scanned': 659, 'New Leads': leads.length, 'Duplicates': 0,
    'Manufacturers': count('Manufacturer'), 'Distributors': count('Distributor'), 'E-commerce': count('E-commerce & D2C'), 'Rejected': 659 - leads.length, 'Errors': 0 }],
  history: [], settings: [
    { Key: 'timezone', Value: 'Asia/Kolkata', Description: 'All dates and schedules use this time zone.' },
    { Key: 'approval_required', Value: 'TRUE', Description: 'TRUE: discovery runs only on days you approve.' },
    { Key: 'cities', Value: 'Bangalore,Chennai,Hyderabad,Coimbatore,Mumbai,Pune,Delhi NCR', Description: 'Target cities, comma separated.' },
    { Key: 'queries_per_batch', Value: '15', Description: 'News searches per hourly batch.' },
    { Key: 'lookback_days', Value: '45', Description: 'Ignore news older than this.' },
  ],
  state: { today: today, approvedToday: false, approvalRequired: true, paused: false, lastRun: 'demo sweep', cursor: 0, totalSearches: 35 },
};
fs.writeFileSync(path.join(__dirname, '..', 'docs', 'demo-data.json'), JSON.stringify(data, null, 1));
console.log('demo-data.json:', leads.length, 'leads');

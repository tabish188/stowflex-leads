// Runs the pure discovery helpers from apps-script/Code.gs in Node.
//   node tests/discovery.test.js          unit checks only
//   node tests/discovery.test.js --live   also fetch real Google News RSS
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const code = fs.readFileSync(path.join(__dirname, '..', 'apps-script', 'Code.gs'), 'utf8');
const ctx = {};
vm.createContext(ctx);
vm.runInContext(code + '\n;this.api = { parseRss, cleanHeadline, extractCompany, normalizeName, normalizeDomain, detectCity, classifySignal, classifySegment, classifyIndustry, analyzeItem, buildQueries, newsUrl, articleKey, shouldResurface, scoreLead };', ctx);
const A = ctx.api;
const now = new Date();

// ── Unit checks on real headline shapes ──
const cases = [
  ['Henkel opens new warehouse in Bengaluru to strengthen supply chain for aerospace, defence sectors', 'Henkel'],
  ['D2C Fashion Brand MyDesignation Bags ₹40 Cr To Expand Offline Presence', 'MyDesignation'],
  ['D2C Brand Nat Habit Raises ₹142 Cr To Scale Offline Expansion', 'Nat Habit'],
  ['TechnoSport Boosts Distribution Network with Bengaluru Warehouse', 'TechnoSport'],
  ['Inovance India expands Chennai operations with new warehouse', 'Inovance India'],
  ['Q Oak Interiors Opens Larger Bengaluru Factory, Plans HSR Layout Experience Centre', 'Q Oak Interiors'],
  ['Minister opens new warehouse at Sivayam', ''],
  ['Why India needs more warehouses', ''],
  ['Tamil Nadu to set up new food park in Coimbatore', ''],
];
for (const [headline, want] of cases) {
  assert.strictEqual(A.extractCompany(headline), want, headline);
}
assert.strictEqual(A.classifySignal('Henkel opens new warehouse in Bengaluru').type, 'Warehouse Expansion');
assert.strictEqual(A.classifySignal('Troo Good opens seventh manufacturing facility in Hyderabad').type, 'New Facility');
assert.strictEqual(A.classifySignal('Brand raises Rs 30 crore in Series A').type, 'Funding & Growth');
assert.strictEqual(A.classifySignal('Company posts quarterly update'), null);
assert.strictEqual(A.detectCity('new plant at Talegaon near Pune').city, 'Pune');
assert.strictEqual(A.detectCity('opens unit in Gurugram').city, 'Delhi NCR');
assert.strictEqual(A.detectCity('nothing here', 'Chennai').fromHeadline, false);
assert.strictEqual(A.classifySegment('D2C brand raises funding'), 'E-commerce & D2C');
assert.strictEqual(A.classifySegment('Pharma distributor expands'), 'Distributor');
assert.strictEqual(A.normalizeName('Inovance India Pvt. Ltd.'), 'inovance');
assert.strictEqual(A.normalizeDomain('https://www.Troogood.in/about'), 'troogood.in');
const rssSample = '<rss><channel><item><title>Henkel opens new warehouse in Bengaluru - The Hindu</title><link>https://news.google.com/x</link><pubDate>' + now.toUTCString() + '</pubDate><source url="https://www.thehindu.com">The Hindu</source></item></channel></rss>';
const items = A.parseRss(rssSample);
assert.strictEqual(items.length, 1);
const res = A.analyzeItem(items[0], { segment: 'Manufacturer', city: 'Bangalore' }, now, 45);
assert.ok(res.lead, 'sample item should be a lead');
assert.strictEqual(res.lead.company, 'Henkel');
assert.strictEqual(res.lead.city, 'Bangalore');
assert.ok(res.lead.score < 60, 'large enterprise penalty applies');
assert.ok(A.shouldResurface({ signalType: 'Funding & Growth', lastSignal: '2026-01-01' }, { signalType: 'Warehouse Expansion', evidenceDate: now }, 30));
assert.ok(!A.shouldResurface({ signalType: 'Warehouse Expansion', lastSignal: new Date(now - 5 * 864e5).toISOString() }, { signalType: 'Warehouse Expansion', evidenceDate: now }, 30));
const qs = A.buildQueries(['Bangalore', 'Chennai', 'Hyderabad', 'Coimbatore', 'Mumbai', 'Pune', 'Delhi NCR'], 45);
assert.strictEqual(qs.length, 35);
console.log('Unit checks passed (' + cases.length + ' headlines, ' + qs.length + ' daily searches).');

// ── Live run against Google News ──
if (!process.argv.includes('--live')) process.exit(0);
(async () => {
  const seen = new Set();
  const leads = [];
  const reasons = {};
  let articles = 0;
  for (const q of qs) {
    await new Promise((ok) => setTimeout(ok, 1200));
    let r = await fetch(A.newsUrl(q), { headers: { 'User-Agent': 'Mozilla/5.0 (StowFlex lead research)' } });
    if (r.status === 429) { await new Promise((ok) => setTimeout(ok, 5000)); r = await fetch(A.newsUrl(q), { headers: { 'User-Agent': 'Mozilla/5.0 (StowFlex lead research)' } }); }
    if (r.status !== 200) { console.log('HTTP', r.status, q.city, q.segment); continue; }
    for (const item of A.parseRss(await r.text())) {
      const key = A.articleKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      articles++;
      const out = A.analyzeItem(item, q, now, 45);
      if (out.lead) {
        if (!leads.some((l) => A.normalizeName(l.company) === A.normalizeName(out.lead.company))) leads.push(out.lead);
      } else reasons[out.reject] = (reasons[out.reject] || 0) + 1;
    }
  }
  leads.sort((a, b) => b.score - a.score);
  fs.writeFileSync(path.join(__dirname, 'live-sample.json'), JSON.stringify(leads, null, 1));
  console.log(`Live: ${qs.length} searches, ${articles} unique articles, ${leads.length} unique companies.`);
  console.log('Rejected:', reasons);
  const bySeg = {};
  leads.forEach((l) => { bySeg[l.segment] = (bySeg[l.segment] || 0) + 1; });
  console.log('By segment:', bySeg);
  for (const l of leads.slice(0, 60)) {
    console.log(`${String(l.score).padStart(3)} | ${l.company.padEnd(28).slice(0, 28)} | ${l.segment.padEnd(16).slice(0, 16)} | ${l.city.padEnd(10)} | ${l.signalType.padEnd(22)} | ${l.headline.slice(0, 90)}`);
  }
})();

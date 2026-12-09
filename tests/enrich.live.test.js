// Tries the contact finder (apps-script/Code.gs helpers) on real company sites,
// using the companies from the last live discovery run (tests/live-sample.json).
//   node tests/discovery.test.js --live && node tests/enrich.live.test.js
// Prints counts only, so nothing about the companies is logged.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ctx = {};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'apps-script', 'Code.gs'), 'utf8') +
  ';this.h = { domainGuesses, nameOnPage, htmlToText, findEmails, findPhones, contactLinks, findPeople, aboutLinks, normalizeDomain, MEDIA_DOMAIN_RE, INDIA_RE, PARKED_RE };', ctx);
const H = ctx.h;
const UA = 'Mozilla/5.0 (compatible; StowFlex lead research)';

// Same as fetchPage_ in Code.gs: follow redirects ourselves to know the final site.
async function fetchPage(url) {
  let u = url;
  for (let hop = 0; hop < 4; hop++) {
    let res;
    try { res = await fetch(u, { redirect: 'manual', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10000) }); } catch (e) { return null; }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return null;
      u = new URL(loc, u).toString();
      continue;
    }
    if (res.status !== 200) return null;
    try { return { url: u, html: (await res.text()).slice(0, 400000) }; } catch (e) { return null; }
  }
  return null;
}

async function findSite(name) {
  for (const d of H.domainGuesses(name).slice(0, 12)) {
    const page = await fetchPage('https://' + d);
    if (!page) continue;
    const final = H.normalizeDomain(page.url);
    if (!final || H.MEDIA_DOMAIN_RE.test(final)) continue;
    const text = H.htmlToText(page.html);
    if (H.PARKED_RE.test(text)) continue;
    if (H.nameOnPage(name, text) && (/\.in$/.test(final) || H.INDIA_RE.test(text))) return { domain: final, html: page.html };
  }
  return null;
}

(async () => {
  const leads = JSON.parse(fs.readFileSync(path.join(__dirname, 'live-sample.json'), 'utf8'));
  const t = { companies: 0, sites: 0, emails: 0, ownDomainEmails: 0, phones: 0, names: 0 };
  for (const l of leads) {
    t.companies++;
    const site = await findSite(l.company);
    if (!site) continue;
    t.sites++;
    let emails = H.findEmails(site.html, site.domain);
    let phones = H.findPhones(site.html);
    if (!emails.length || !phones.length) {
      for (const u of H.contactLinks(site.html, site.domain)) {
        const p = await fetchPage(u);
        if (!p) continue;
        emails = emails.concat(H.findEmails(p.html, site.domain));
        phones = phones.concat(H.findPhones(p.html));
        if (emails.length) break;
      }
    }
    let people = H.findPeople(site.html, l.company);
    if (!people.length) {
      for (const u of H.aboutLinks(site.html, site.domain)) {
        const p = await fetchPage(u);
        if (!p) continue;
        people = H.findPeople(p.html, l.company);
        emails = emails.concat(H.findEmails(p.html, site.domain));
        if (people.length) break;
      }
    }
    if (people.length) t.names++;
    if (process.argv.includes('--show')) console.log(site.domain, JSON.stringify(people), emails.slice(0, 2));
    if (emails.length) t.emails++;
    if (emails.some((e) => e.endsWith('@' + site.domain))) t.ownDomainEmails++;
    if (phones.length) t.phones++;
  }
  console.log('Contact finder on live leads:', t);
})();

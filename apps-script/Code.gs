/**
 * StowFlex Lead Engine — Google Apps Script backend (free, always on).
 *
 * Bound to the "StowFlex Leads" Google Sheet. It:
 *   - keeps the Sheet as the lead database (tabs created by setup()),
 *   - discovers companies from Google News RSS (free, no key) with evidence,
 *   - runs only after you approve the day's discovery (Asia/Kolkata),
 *   - serves a token-protected JSON API for the dashboard and the Sellbird bridge.
 *
 * Nothing here sends email to prospects. The only email it sends is the
 * morning approval reminder, to you.
 *
 * Pure helpers (parsing, classification, scoring) touch no Google service, so
 * tests/discovery.test.js can run them in Node against live RSS.
 */

// ── Constants ────────────────────────────────────────────────────────────

const TZ = 'Asia/Kolkata';

const LEAD_TABS = ['Manufacturers', 'Distributors', 'E-commerce & D2C'];
const SEGMENT_TAB = {
  'Manufacturer': 'Manufacturers',
  'Distributor': 'Distributors',
  'E-commerce & D2C': 'E-commerce & D2C',
};

const LEAD_HEADERS = [
  'Lead ID', 'Company', 'Website', 'Domain', 'Segment', 'Industry', 'City',
  'Company Size', 'Buying Signal', 'Signal Type', 'Evidence URL', 'Evidence Date',
  'Source', 'Warehousing Need', 'StowFlex Service', 'Decision Maker', 'Title',
  'Business Email', 'Email Status', 'Lead Score', 'Qualification',
  'Outreach Status', 'First Discovered', 'Last Signal Date', 'Last Updated',
  'Notes', 'Sellbird ID',
];
const INTERESTED_HEADERS = [
  'Lead ID', 'Company', 'Segment', 'City', 'Contact', 'Email',
  'Reply Summary', 'Reply Date', 'Next Step', 'Updated',
];
const SUMMARY_HEADERS = [
  'Date', 'Approved At', 'Searches', 'Articles Scanned', 'New Leads',
  'Duplicates', 'Manufacturers', 'Distributors', 'E-commerce', 'Rejected', 'Errors',
];
const HISTORY_HEADERS = [
  'Run ID', 'Time', 'Trigger', 'Segment', 'City', 'Query', 'Articles', 'New',
  'Duplicates', 'Status', 'Error',
];
const SETTINGS_HEADERS = ['Key', 'Value', 'Description'];
const ARTICLE_HEADERS = ['Key', 'Seen', 'Title'];

const DEFAULT_SETTINGS = [
  ['timezone', TZ, 'All dates and schedules use this time zone.'],
  ['discovery_paused', 'FALSE', 'TRUE stops all discovery until resumed.'],
  ['approval_required', 'TRUE', 'TRUE: discovery runs only on days you approve.'],
  ['approved_date', '', 'The day discovery was last approved (yyyy-MM-dd).'],
  ['approved_at', '', 'When it was approved.'],
  ['cities', 'Bangalore,Chennai,Hyderabad,Coimbatore,Mumbai,Pune,Delhi NCR', 'Target cities, comma separated.'],
  ['queries_per_batch', '15', 'News searches per hourly batch.'],
  ['lookback_days', '45', 'Ignore news older than this.'],
  ['run_hours', '9-19', 'Hours (IST) when approved discovery may run.'],
  ['resurface_after_days', '30', 'A known company returns as New Signal when news is this much newer.'],
  ['min_score_qualified', '40', 'Leads below this score are marked Needs Review.'],
  ['notify_email', '', 'Where the 08:00 approval reminder goes. Blank = the Sheet owner.'],
  ['dashboard_url', '', 'Link included in the reminder email.'],
  ['cursor_date', '', 'Internal: day of the current discovery cycle.'],
  ['cursor_index', '0', 'Internal: next search in today\'s cycle.'],
  ['last_run', '', 'Internal: result of the last batch.'],
];
const EDITABLE_SETTINGS = [
  'cities', 'queries_per_batch', 'lookback_days', 'run_hours',
  'resurface_after_days', 'min_score_qualified', 'notify_email', 'dashboard_url',
];

const CITY_ALIASES = {
  'Bangalore': ['bengaluru', 'bangalore'],
  'Chennai': ['chennai', 'sriperumbudur', 'hosur'],
  'Hyderabad': ['hyderabad', 'secunderabad'],
  'Coimbatore': ['coimbatore', 'tiruppur', 'tirupur'],
  'Mumbai': ['mumbai', 'navi mumbai', 'thane', 'bhiwandi'],
  'Pune': ['pune', 'chakan', 'talegaon', 'pimpri', 'ranjangaon'],
  'Delhi NCR': ['delhi', 'new delhi', 'gurugram', 'gurgaon', 'noida', 'greater noida', 'faridabad', 'ghaziabad', 'manesar'],
};
const CITY_QUERY = {
  'Bangalore': '(Bengaluru OR Bangalore)',
  'Chennai': 'Chennai',
  'Hyderabad': 'Hyderabad',
  'Coimbatore': '(Coimbatore OR Tiruppur)',
  'Mumbai': '(Mumbai OR Bhiwandi OR Thane)',
  'Pune': 'Pune',
  'Delhi NCR': '(Delhi OR Gurugram OR Noida)',
};

// Searches per segment; each runs once per city. Google News reads OR and quotes.
const SEGMENT_QUERIES = [
  ['Manufacturer', '("new plant" OR "new factory" OR "manufacturing facility" OR "manufacturing unit") (FMCG OR food OR beverage OR electronics OR furniture OR apparel OR pharma OR consumer)'],
  ['Manufacturer', '(manufacturer OR maker) ("new warehouse" OR "capacity expansion" OR "expands capacity" OR "distribution centre")'],
  ['Distributor', '(distributor OR distribution OR wholesale) ("new warehouse" OR "distribution centre" OR "distribution network" OR expands)'],
  ['E-commerce & D2C', '(D2C OR "direct-to-consumer" OR "e-commerce brand" OR "online brand") (raises OR funding OR expands OR warehouse OR fulfilment)'],
  ['', '(hiring OR "to hire" OR recruit) (warehouse OR logistics OR "supply chain")'],
];

// Ordered: the first matching rule names the signal.
const SIGNAL_RULES = [
  ['Warehouse Expansion', 35, /\bwarehous\w*|fulfil?ment (centre|center|hub)|distribution (centre|center|hub)|storage facility|logistics hub/],
  ['New Facility', 32, /\b(new|opens?|opened|inaugurat\w*|sets? up|set up|commission\w*|greenfield|breaks ground)\b.{0,50}\b(plant|factory|facility|unit|manufacturing)\b|\bmanufacturing (facility|unit|plant|hub)\b|\bnew (plant|factory)\b/],
  ['Distribution Expansion', 30, /\bdistribution network|\bdistributors?\b|\bdealer network|\bretail footprint|\boffline (presence|expansion|stores|retail)|\bstores? across|\bdistribution\b/],
  ['Hiring', 28, /\b(hiring|to hire|recruit\w*|jobs)\b.{0,60}\b(warehouse|logistics|supply chain|fulfil?ment)\b|\b(warehouse|logistics|supply chain)\b.{0,40}\b(hiring|jobs|recruit\w*)\b/],
  ['Funding & Growth', 22, /\braises?\b|\braised\b|\bfunding\b|\bseries [a-e]\b|\bseed round\b|\bbags\b.{0,20}(cr|crore|mn|million)|\binvest(s|ment)?\b.{0,30}(cr|crore|mn|million)/],
  ['Business Expansion', 20, /\bexpan(d|ds|ded|sion|ding)\b|\benters?\b|\bforays?\b|\bfootprint\b|\bscal(e|es|ing) up\b|\bdoubles?\b/],
];

const SEGMENT_RULES = [
  ['E-commerce & D2C', /\bd2c\b|direct-to-consumer|direct to consumer|\be-?commerce\b|\bonline (brand|retailer|store)\b|\bshopify\b|quick commerce|\bbrand\b.{0,30}\b(raises|funding|series)\b/],
  ['Distributor', /\bdistributors?\b|\bwholesal\w*|\bdistribution (company|firm|business|network)\b|\bstockist/],
  ['Manufacturer', /\bmanufactur\w*|\bplant\b|\bfactory\b|\bmaker\b|\bproduction (unit|facility)/],
];

const INDUSTRY_RULES = [
  ['Pharmaceutical', /\bpharma\w*|\bdrugs?\b|\bmedicines?\b|\bapi\b|\bformulations?\b/],
  ['Electronics', /\belectronic\w*|\bsemiconductor|\bsmartphones?|\bmobile phones?|\bappliances?|\bcomponents?\b|\bpcb\b|\bconsumer durables/],
  ['Furniture', /\bfurniture|\binteriors?\b|\bfurnishing|\bmattress/],
  ['Apparel', /\bapparel|\bgarments?|\btextiles?|\bfashion|\bclothing|\bknitwear|\bfootwear|\bshoes?\b/],
  ['Food & Beverage', /\bfoods?\b|\bbeverages?|\bdairy|\bsnacks?|\bdrinks?\b|\bbakery|\bspices|\bmillets?|\bchikki|\bice cream|\bcoffee|\btea\b/],
  ['Beauty & Personal Care', /\bbeauty|\bcosmetic|\bskin ?care|\bpersonal care|\bhair ?care/],
  ['FMCG', /\bfmcg\b|\bconsumer goods|\bpackaged/],
];

// Not prospects: public bodies, investor news, listicles.
const NOISE_RE = /\b(minister|ministry|govt|government|chief minister|collector|municipal|police|court|railways?|panchayat|mla|psu|state-run|cooperative|co-operative|civil supplies|ipo|shares?|stocks?|sensex|nifty|q[1-4] (results|profit)|quarterly|net profit|market size|market report|outlook|how to|why|what is|top \d+|best \d+|explained|opinion|editorial|obituary|usfda|eir|warning letter|recall|fda approval|gst|tax|(h1|h2|q[1-4]) fy\d*)\b/i;

// Businesses that don't move physical goods through warehouses, or need licensed storage.
const NON_PRODUCT_RE = /\b(power|electricity|discom|transmission|hvdc|grid|solar|wind|bess|battery storage|energy|oil|gas|refinery|cement|steel|mining|defen[cs]e|ammunition|weapons|firearms|aerospace|aero-?engine|mro|airline|airport|hotels?|hospitality|resort|hospitals?|clinic|healthcare services|gym|fitness|real estate|realty|housing|homes|workspace|co-?working|office space|it services|software|saas|technology hub|tech hub|delivery cent(er|re)|capability cent(er|re)|gcc|bank|banking|insurance|mutual fund|mfd|fintech|lending|travel|tourism|school|university|education|edtech|telecom|data cent(er|re)|chatgpt|ai-powered|tequila|whisk(e)?y|spirits|liquor|wine|beer|brewery|distillery|restaurants?|cafe|qsr|cinema|films?|media|metro|smart city|loan|summit|conclave|expo)\b/i;

// Places outside the 7 target cities: a headline naming one (and no target city) is elsewhere.
const OTHER_PLACES_RE = /\b(goa|gujarat|ahmedabad|vadodara|surat|rajasthan|jaipur|kolkata|west bengal|odisha|bhubaneswar|assam|guwahati|bihar|patna|lucknow|kanpur|uttar pradesh|punjab|ludhiana|chandigarh|himachal|uttarakhand|madhya pradesh|indore|bhopal|nagpur|nashik|aurangabad|kerala|kochi|kozhikode|trivandrum|thiruvananthapuram|visakhapatnam|vizag|andhra pradesh|nellore|sri city|tirupati|vijayawada|mysuru|mysore|mangaluru|mangalore|hubli|belagavi|madurai|trichy|tiruchirappalli|salem|kheda|nandesari|nuh|sanand|dholera|jharkhand|chhattisgarh|raipur|u\.k\.|britain|london|u\.s\.|us-based|usa|america|china|japan|germany|italy|france|spain|turkey|turkish|korea|korean|taiwan|swiss|switzerland|netherlands|dutch|sweden|denmark|israel|canada|europe|dubai|uae|saudi|singapore|bangladesh|dhaka|sri lanka|nepal|vietnam|thailand|africa|australia)\b/i;

// Company-name words that mean "makes things".
const MAKER_NAME_RE = /\b(foods?|pharma\w*|industries|textiles?|mills|labs?|laboratories|electronics|manufactur\w*|fabrics?|garments?|exports?|polymers?|plast\w*|chemicals?|agro|dairy|beverages?|snacks|spices|apparels?|knit\w*|furniture|cosmetics|healthcare products)\b/i;

// Warehousing and logistics providers are StowFlex's competitors, not buyers.
const COMPETITOR_RE = /\b(indospace|welspun one|esr|blackstone|horizon industrial|allcargo|delhivery|ecom express|shadowfax|xpressbees|blue dart|bluedart|mahindra logistics|tvs supply chain|tci|transport corporation|gati|safexpress|stellar value chain|prozo|holisol|warehousing (firm|company|developer|platform)|logistics (firm|company|provider|startup|platform|park)|industrial park|3pl)\b/i;

// Large groups usually run their own logistics: kept, but scored down.
const LARGE_RE = /^(hyundai|tata|reliance|adani|mahindra|samsung|lg|pepsico|coca-cola|hul|hindustan unilever|itc|nestle|amazon|flipkart|walmart|apple|foxconn|maruti|toyota|honda|bajaj|godrej|dabur|britannia|parle|amul|larsen|l&t|jsw|vedanta|swiggy|zomato|zepto|blinkit|bigbasket|dmart|avenue supermarts|marico|emami|asian paints|sun pharma|cipla|dr reddy|lupin|siemens|bosch|schneider|abb|havells|voltas|whirlpool|haier|xiaomi|vivo|oppo|dixon|ikea|unilever|procter|p&g|colgate|henkel|danone|mondelez|kellogg|hershey|ford|kia|tvs|hero|ashok leyland|bharat|indian oil|ongc|nhai|udaan)\b/i;

const SUBJECT_VERBS = /\s(opens|opened|inaugurates|inaugurated|sets up|set up|to set up|launches|launched|expands|expanded|to expand|raises|raised|bags|secures|secured|plans|planning|announces|announced|unveils|commissions|commissioned|starts|begins|invests|to invest|invested|acquires|acquired|enters|forays|adds|boosts|strengthens|eyes|ramps|commences|builds|to build|signs|leases|leased|takes|hires|to hire|is hiring|lines up|doubles|triples|scales|mulls|readies|breaks ground|bets|partners|gets|receives|onboards|moves|shifts|completes|marks|crosses|targets|aims|grants|approves|approved|projects|evolving|evolves|records|reports|posts|says|said|sign|begin|launch|unveiled|bags|wins|lands|appoints|names|ties up|collaborates|joins|introduces|debuts|will|to)\b/i;

const DESCRIPTOR_RE = /\b(based|brand|startup|start-up|maker|manufacturer|company|firm|major|giant|player|distributor|platform|retailer|label|unicorn|homegrown|leader|specialist|producer|exporter|supplier|house of brands)\s+(?=[A-Z0-9])/gi;

/** "Kerala-based D2C brand MyDesignation" -> "MyDesignation": drop everything up to the last descriptor word. */
function stripDescriptors(subject) {
  let cut = 0;
  let m;
  DESCRIPTOR_RE.lastIndex = 0;
  while ((m = DESCRIPTOR_RE.exec(subject)) !== null) {
    const next = subject.charAt(m.index + m[0].length);
    if (/[A-Z0-9]/.test(next)) cut = m.index + m[0].length;
  }
  return subject.slice(cut);
}

const NAME_STOP = /^(the|this|minister|ministers|cm|pm|officials?|ministry|collector|police|court|mayor|governor|india|indian|govt|government|centre|center|state|new|company|firm|startup|report|exclusive|breaking|watch|video|photos?|news|update|tamil nadu|karnataka|telangana|maharashtra|andhra pradesh|kerala|gujarat|uttar pradesh|haryana|delhi|mumbai|chennai|pune|hyderabad|bengaluru|bangalore|coimbatore|noida|gurugram|it|its|why|how|what|d2c|fmcg|e-commerce|ecommerce|budget|markets?|industry|sector|investors?|retail|wholesale)$/i;

// ── Pure helpers (no Google services) ─────────────────────────────────────

function decodeEntities(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&');
}

/** Items from a Google News RSS document: {title, link, pubDate, source}. */
function parseRss(xml) {
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = re.exec(xml || '')) !== null) {
    const block = m[1];
    const pick = (tag) => {
      const r = new RegExp('<' + tag + '[^>]*>([\\s\\S]*?)<\\/' + tag + '>').exec(block);
      return r ? decodeEntities(r[1]).trim() : '';
    };
    const sourceUrl = (/<source url="([^"]*)"/.exec(block) || [])[1] || '';
    items.push({
      title: pick('title'),
      link: pick('link'),
      pubDate: pick('pubDate'),
      source: pick('source'),
      sourceUrl: decodeEntities(sourceUrl),
    });
  }
  return items;
}

/** Headline without the trailing " - Publisher" and leading tags. */
function cleanHeadline(title, source) {
  let t = String(title || '').trim();
  if (source && t.endsWith(' - ' + source)) {
    t = t.slice(0, -(' - ' + source).length);
  } else {
    const i = t.lastIndexOf(' - ');
    if (i > 20) t = t.slice(0, i);
  }
  t = t.replace(/^\s*[\[{(][^\]})]{1,30}[\]})]\s*/, '')
    .replace(/^(exclusive|breaking|watch|video|update|just in)\s*[:|-]\s*/i, '');
  return t.trim();
}

/** The company a headline is about, or '' when it isn't clearly one. */
function extractCompany(headline) {
  let h = String(headline || '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').trim();
  let subject = '';
  const poss = /^([A-Z0-9][\w&.+\-]*(?:\s+[A-Z0-9][\w&.+\-]*){0,4})'s\s/.exec(h);
  const verb = SUBJECT_VERBS.exec(' ' + h);
  if (verb && verb.index > 0) {
    subject = h.slice(0, verb.index - 1).trim();
  }
  if (!subject && poss) subject = poss[1];
  if (!subject) return '';
  subject = subject.replace(/,.*$/, '').replace(/\s*:\s*$/, '').trim();
  subject = stripDescriptors(subject);
  // "Japan's Omron Healthcare" -> "Omron Healthcare"
  const lead = /^([A-Z][\w.]*)'s\s+(?=[A-Z0-9])/.exec(subject);
  if (lead && (NAME_STOP.test(lead[1]) || OTHER_PLACES_RE.test(lead[1]))) subject = subject.slice(lead[0].length);
  if (/[₹$€£]|\bcrore\b|\bcr\b|\d{2,}/i.test(subject) && !/^[A-Z0-9][\w&.+\-]*\d/.test(subject)) return '';
  subject = subject.replace(/'s$/, '').replace(/^["']|["']$/g, '').trim();
  const words = subject.split(/\s+/);
  if (!subject || words.length > 6 || subject.length > 60) return '';
  if (!/^[A-Z0-9]/.test(subject)) return '';
  if (NAME_STOP.test(subject)) return '';
  if (words.every((w) => NAME_STOP.test(w))) return '';
  if (/^(rs|inr|₹|\d+(\.\d+)?)\b/i.test(subject)) return '';
  return subject;
}

function normalizeName(name) {
  return String(name || '').toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\b(pvt|private|ltd|limited|llp|inc|india|the|co|company|corp|corporation|group)\b/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

function normalizeDomain(d) {
  let s = String(d || '').trim().toLowerCase();
  if (!s) return '';
  s = s.replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').split(/[\/?#]/)[0];
  return s.replace(/\.$/, '');
}

function detectCity(text, fallback) {
  const low = ' ' + String(text || '').toLowerCase() + ' ';
  for (const city of Object.keys(CITY_ALIASES)) {
    for (const alias of CITY_ALIASES[city]) {
      if (new RegExp('[^a-z]' + alias.replace(/ /g, '\\s') + '[^a-z]').test(low)) {
        return { city: city, fromHeadline: true };
      }
    }
  }
  return { city: fallback || '', fromHeadline: false };
}

function classifySignal(text) {
  const low = String(text || '').toLowerCase();
  for (const [type, strength, re] of SIGNAL_RULES) {
    if (re.test(low)) return { type: type, strength: strength };
  }
  return null;
}

function classifySegment(text, fallback) {
  const low = String(text || '').toLowerCase();
  for (const [seg, re] of SEGMENT_RULES) if (re.test(low)) return seg;
  return fallback || '';
}

function classifyIndustry(text, segment) {
  const low = String(text || '').toLowerCase();
  for (const [ind, re] of INDUSTRY_RULES) if (re.test(low)) return ind;
  if (segment === 'Distributor') return 'Wholesale & Distribution';
  if (segment === 'E-commerce & D2C') return 'Consumer Brand';
  return 'Consumer Goods';
}

/** What the evidence implies, and the StowFlex service that fits. Never a claim of need. */
function needAndService(signalType, segment) {
  const ecom = segment === 'E-commerce & D2C';
  const map = {
    'Warehouse Expansion': ['Implied: already adding warehouse space; may need overflow, flexible or other-city capacity.', 'B2B Warehousing / Co-warehousing'],
    'New Facility': ['Implied: new or larger production; finished goods need storage and onward distribution.', 'Storage & Distribution'],
    'Distribution Expansion': ['Implied: wider distribution; regional stock points and inventory control.', 'Storage & Distribution + Inventory Management'],
    'Hiring': ['Implied: building warehouse or logistics capacity in-house; could be outsourced.', 'Third-Party Logistics (3PL)'],
    'Funding & Growth': ecom
      ? ['Implied: growth capital for a consumer brand; order volume and fulfilment load likely to rise.', 'E-commerce Fulfilment / Order Fulfilment']
      : ['Implied: growth capital; inventory and storage needs likely to grow.', 'B2B Warehousing'],
    'Business Expansion': ecom
      ? ['Implied: entering new markets; needs stock close to new customers.', 'E-commerce Fulfilment / Co-warehousing']
      : ['Implied: entering new cities or markets; needs local stock without building a warehouse.', 'Co-warehousing / 3PL'],
  };
  return map[signalType] || ['', ''];
}

function ageDays(date, now) {
  return Math.floor((now.getTime() - date.getTime()) / 86400000);
}

function scoreLead(lead, now) {
  let s = lead.signalStrength || 0;
  if (lead.segment) s += 8;
  if (lead.industry && !/^(Consumer Goods|Consumer Brand|Wholesale & Distribution)$/.test(lead.industry)) s += 7;
  if (lead.city) s += lead.cityFromHeadline ? 15 : 8;
  const age = lead.evidenceDate ? ageDays(lead.evidenceDate, now) : 999;
  s += age <= 14 ? 15 : age <= 30 ? 10 : age <= 90 ? 5 : 0;
  if (lead.company) s += 10;
  if (lead.website) s += 5;
  if (lead.emailStatus === 'verified') s += 5;
  if (LARGE_RE.test(lead.company || '')) s -= 25;
  return Math.max(0, Math.min(100, s));
}

/**
 * Turn one news item into a lead, or explain why not: {lead} or {reject}.
 * query = {segment, city, text}.
 */
function analyzeItem(item, query, now, lookbackDays) {
  const headline = cleanHeadline(item.title, item.source);
  if (!headline) return { reject: 'empty' };
  const date = item.pubDate ? new Date(item.pubDate) : null;
  if (date && !isNaN(date) && ageDays(date, now) > lookbackDays) return { reject: 'old' };
  if (NOISE_RE.test(headline)) return { reject: 'noise' };
  const signal = classifySignal(headline);
  if (!signal) return { reject: 'no signal' };
  const company = extractCompany(headline);
  if (!company) return { reject: 'no company' };
  if (COMPETITOR_RE.test(company) || /\b(logistics|warehousing|supply chain)\b/i.test(company)) {
    return { reject: 'competitor' };
  }
  if (NON_PRODUCT_RE.test(headline) || NON_PRODUCT_RE.test(company)) return { reject: 'not goods' };
  const where = detectCity(headline, query.city);
  if (!where.fromHeadline && OTHER_PLACES_RE.test(headline)) return { reject: 'outside cities' };
  let segment = classifySegment(headline, '');
  if (!segment && MAKER_NAME_RE.test(company)) segment = 'Manufacturer';
  if (!segment && /\boffline (retail|presence|stores?)|\bnew store|\bexperience cent(re|er)|\bbrand\b/i.test(headline)) segment = 'E-commerce & D2C';
  const productEvidence = !!segment || INDUSTRY_RULES.some((r) => r[1].test(headline.toLowerCase()));
  // Weak signals need proof the company deals in goods; strong ones (plant, warehouse) are proof.
  if (!productEvidence && signal.strength < 32) return { reject: 'not goods' };
  segment = segment || query.segment || 'Manufacturer';
  const industry = classifyIndustry(headline, segment);
  const ns = needAndService(signal.type, segment);
  const lead = {
    company: company,
    segment: segment,
    industry: industry,
    city: where.city,
    cityFromHeadline: where.fromHeadline,
    headline: headline,
    signalType: signal.type,
    signalStrength: signal.strength,
    evidenceUrl: item.link,
    evidenceDate: date && !isNaN(date) ? date : null,
    source: item.source || '',
    need: ns[0],
    service: ns[1],
    website: '',
    emailStatus: '',
  };
  lead.score = scoreLead(lead, now);
  return { lead: lead };
}

/** Every (segment, city) search for one day, in a fixed order. */
function buildQueries(cities, lookbackDays) {
  const out = [];
  for (const [segment, text] of SEGMENT_QUERIES) {
    for (const city of cities) {
      const cq = CITY_QUERY[city] || city;
      out.push({
        segment: segment,
        city: city,
        text: text + ' ' + cq + ' when:' + lookbackDays + 'd',
      });
    }
  }
  return out;
}

function newsUrl(q) {
  return 'https://news.google.com/rss/search?q=' + encodeURIComponent(q.text) +
    '&hl=en-IN&gl=IN&ceid=IN:en';
}

function articleKey(item) {
  return normalizeName(cleanHeadline(item.title, item.source)).slice(0, 120);
}

/** Should a new signal re-open a known company? */
function shouldResurface(existing, lead, resurfaceDays) {
  if (!lead.evidenceDate) return false;
  const last = existing.lastSignal ? new Date(existing.lastSignal) : null;
  if (!last || isNaN(last)) return true;
  if (existing.signalType !== lead.signalType && lead.evidenceDate > last) return true;
  return ageDays(lead.evidenceDate, last) >= resurfaceDays;
}

// ── Sheet access ──────────────────────────────────────────────────────────

function ss_() { return SpreadsheetApp.getActive(); }

function sheet_(name, headers) {
  const ss = ss_();
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (headers) {
    const first = sh.getRange(1, 1, 1, headers.length).getValues()[0];
    if (first.join('') === '') {
      sh.getRange(1, 1, 1, headers.length).setValues([headers])
        .setFontWeight('bold').setBackground('#f0efec');
      sh.setFrozenRows(1);
    }
  }
  return sh;
}

function rows_(name) {
  const sh = ss_().getSheetByName(name);
  if (!sh || sh.getLastRow() < 2) return [];
  const values = sh.getDataRange().getValues();
  const headers = values[0];
  return values.slice(1).map((r, i) => {
    const o = { _row: i + 2 };
    headers.forEach((h, j) => { o[h] = r[j] instanceof Date ? fmtCell_(r[j]) : r[j]; });
    return o;
  });
}

/** Sheets turns "2026-12-09" into a date; give it back as the text it was. */
function fmtCell_(d) {
  return Utilities.formatDate(d, TZ, 'HH:mm') === '00:00' ? fmtDate_(d) : fmtDateTime_(d);
}

function appendObjects_(name, headers, objs) {
  if (!objs.length) return;
  const sh = sheet_(name, headers);
  const values = objs.map((o) => headers.map((h) => (o[h] === undefined ? '' : o[h])));
  sh.getRange(sh.getLastRow() + 1, 1, values.length, headers.length).setValues(values);
}

function updateObject_(name, rowNumber, fields) {
  const sh = ss_().getSheetByName(name);
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  for (const key of Object.keys(fields)) {
    const col = headers.indexOf(key);
    if (col >= 0) sh.getRange(rowNumber, col + 1).setValue(fields[key]);
  }
}

function fmtDate_(d) { return Utilities.formatDate(d || new Date(), TZ, 'yyyy-MM-dd'); }
function fmtDateTime_(d) { return Utilities.formatDate(d || new Date(), TZ, 'yyyy-MM-dd HH:mm'); }
function today_() { return fmtDate_(new Date()); }

/**
 * Settings are text. Sheets may have turned some into dates or booleans
 * ("2026-12-09", "9-19" read as 19 September, "TRUE"), so read them back as text.
 */
function settings_() {
  const out = {};
  const sh = ss_().getSheetByName('Settings');
  if (!sh || sh.getLastRow() < 2) return out;
  sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues().forEach((r) => {
    const key = String(r[0]);
    let v = r[1];
    if (v instanceof Date) {
      v = key === 'run_hours'
        ? Number(Utilities.formatDate(v, TZ, 'M')) + '-' + Number(Utilities.formatDate(v, TZ, 'd'))
        : fmtCell_(v);
    } else if (typeof v === 'boolean') {
      v = v ? 'TRUE' : 'FALSE';
    }
    if (key) out[key] = String(v);
  });
  return out;
}

function setSetting_(key, value) {
  const sh = sheet_('Settings', SETTINGS_HEADERS);
  const keys = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues().map((r) => String(r[0])) : [];
  const i = keys.indexOf(key);
  const row = i >= 0 ? i + 2 : sh.getLastRow() + 1;
  if (i < 0) sh.getRange(row, 1).setValue(key);
  sh.getRange(row, 2).setNumberFormat('@').setValue(String(value));
}

/** Store every setting as plain text, repairing any Sheets already converted. */
function repairSettings_() {
  const s = settings_();
  const sh = sheet_('Settings', SETTINGS_HEADERS);
  if (sh.getLastRow() < 2) return;
  const keys = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues().map((r) => String(r[0]));
  const range = sh.getRange(2, 2, keys.length, 1);
  range.setNumberFormat('@');
  range.setValues(keys.map((k) => [s[k] === undefined ? '' : s[k]]));
}

// ── Setup ─────────────────────────────────────────────────────────────────

/** Run once from the editor: tabs, settings, triggers, access token. */
function setup() {
  LEAD_TABS.forEach((t) => sheet_(t, LEAD_HEADERS));
  sheet_('Interested Leads', INTERESTED_HEADERS);
  sheet_('Daily Summary', SUMMARY_HEADERS);
  sheet_('Discovery History', HISTORY_HEADERS);
  const st = sheet_('Settings', SETTINGS_HEADERS);
  const have = Object.keys(settings_());
  DEFAULT_SETTINGS.filter((r) => have.indexOf(r[0]) < 0).forEach((r) => st.appendRow(r));
  repairSettings_();
  const art = sheet_('_Articles', ARTICLE_HEADERS);
  art.hideSheet();
  const blank = ss_().getSheetByName('Sheet1');
  if (blank && blank.getLastRow() === 0 && ss_().getSheets().length > 1) ss_().deleteSheet(blank);

  ScriptApp.getProjectTriggers().forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('morningPrompt').timeBased().atHour(8).everyDays(1).inTimezone(TZ).create();
  ScriptApp.newTrigger('hourlyDiscovery').timeBased().everyHours(1).create();

  const props = PropertiesService.getScriptProperties();
  let token = props.getProperty('API_TOKEN');
  if (!token) {
    token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
    props.setProperty('API_TOKEN', token);
  }
  Logger.log('Setup done. Your access token (keep it private): ' + token);
  return token;
}

/** Run from the editor to issue a new token; the old one stops working. */
function rotateToken() {
  PropertiesService.getScriptProperties().deleteProperty('API_TOKEN');
  return setup();
}

// ── Scheduling and approval ───────────────────────────────────────────────

function approvedToday_(s) {
  if (String(s.approval_required).toUpperCase() !== 'TRUE') return true;
  return s.approved_date === today_();
}

function withinRunHours_(s) {
  const parts = String(s.run_hours || '9-19').split('-').map(Number);
  const hour = Number(Utilities.formatDate(new Date(), TZ, 'H'));
  return hour >= parts[0] && hour <= parts[1];
}

/** 08:00 IST: remind you to approve today's discovery. */
function morningPrompt() {
  const s = settings_();
  if (String(s.discovery_paused).toUpperCase() === 'TRUE') return;
  if (approvedToday_(s)) return;
  const to = s.notify_email || Session.getEffectiveUser().getEmail();
  if (!to) return;
  const link = s.dashboard_url ? '\n\nApprove here: ' + s.dashboard_url : '';
  MailApp.sendEmail(to, 'StowFlex: approve today\'s lead discovery?',
    'Discovery is waiting for your approval for ' + today_() + '.' + link +
    '\n\nNothing runs until you press Approve today. No email is sent to any prospect from here.');
}

/** Hourly: one batch of searches, only on an approved, unpaused day. */
function hourlyDiscovery() {
  const s = settings_();
  if (String(s.discovery_paused).toUpperCase() === 'TRUE') return;
  if (!approvedToday_(s) || !withinRunHours_(s)) return;
  runBatch_('schedule');
}

/** Editor helper: one small batch, ignoring approval, to check it works. */
function testDiscovery() {
  return runBatch_('test', 3);
}

// ── Discovery ─────────────────────────────────────────────────────────────

function leadIndex_() {
  const byName = {};
  const byDomain = {};
  for (const tab of LEAD_TABS) {
    for (const r of rows_(tab)) {
      const entry = { tab: tab, row: r._row, signalType: r['Signal Type'], lastSignal: r['Last Signal Date'], notes: r.Notes, id: r['Lead ID'] };
      const n = normalizeName(r.Company);
      if (n) byName[n] = entry;
      const d = normalizeDomain(r.Domain);
      if (d) byDomain[d] = entry;
    }
  }
  return { byName: byName, byDomain: byDomain };
}

function newLeadId_() {
  return 'SF-' + Utilities.formatDate(new Date(), TZ, 'yyyyMMdd') + '-' +
    Math.random().toString(36).slice(2, 7).toUpperCase();
}

function runBatch_(trigger, maxQueries) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return { ok: false, error: 'A batch is already running.' };
  try {
    const s = settings_();
    const now = new Date();
    const today = today_();
    const lookback = Number(s.lookback_days) || 45;
    const cities = String(s.cities || '').split(',').map((c) => c.trim()).filter(Boolean);
    const queries = buildQueries(cities, lookback);
    let cursor = s.cursor_date === today ? Number(s.cursor_index) || 0 : 0;
    if (trigger !== 'test' && cursor >= queries.length) {
      return { ok: true, done: true, message: 'Today\'s searches are all done.' };
    }
    const n = maxQueries || Number(s.queries_per_batch) || 15;
    const batch = trigger === 'test' ? queries.slice(0, n) : queries.slice(cursor, cursor + n);
    const runId = 'R-' + Utilities.formatDate(now, TZ, 'yyyyMMdd-HHmmss');

    const seenSheet = sheet_('_Articles', ARTICLE_HEADERS);
    const seen = {};
    if (seenSheet.getLastRow() > 1) {
      seenSheet.getRange(2, 1, seenSheet.getLastRow() - 1, 1).getValues().forEach((r) => { seen[r[0]] = true; });
    }
    const index = leadIndex_();
    const resurfaceDays = Number(s.resurface_after_days) || 30;
    const minScore = Number(s.min_score_qualified) || 40;

    const request = (q) => ({
      url: newsUrl(q), muteHttpExceptions: true,
      headers: { 'User-Agent': 'Mozilla/5.0 (StowFlex lead research)' },
    });
    // Small parallel groups, and one slower retry for any search Google throttled (HTTP 429).
    const responses = [];
    for (let i = 0; i < batch.length; i += 5) {
      UrlFetchApp.fetchAll(batch.slice(i, i + 5).map(request)).forEach((r) => responses.push(r));
      Utilities.sleep(1500);
    }
    responses.forEach((r, i) => {
      if (r.getResponseCode() === 429 || r.getResponseCode() >= 500) {
        Utilities.sleep(4000);
        responses[i] = UrlFetchApp.fetch(request(batch[i]).url, request(batch[i]));
      }
    });

    const newLeads = { 'Manufacturers': [], 'Distributors': [], 'E-commerce & D2C': [] };
    const newArticles = [];
    const history = [];
    const totals = { searches: 0, articles: 0, fresh: 0, dupes: 0, rejected: 0, errors: 0, bySeg: {} };

    batch.forEach((q, i) => {
      const res = responses[i];
      const h = { 'Run ID': runId, 'Time': fmtDateTime_(now), 'Trigger': trigger, 'Segment': q.segment || 'Any', 'City': q.city, 'Query': q.text, 'Articles': 0, 'New': 0, 'Duplicates': 0, 'Status': 'ok', 'Error': '' };
      totals.searches++;
      if (res.getResponseCode() !== 200) {
        h.Status = 'error'; h.Error = 'HTTP ' + res.getResponseCode(); totals.errors++;
        history.push(h); return;
      }
      const items = parseRss(res.getContentText());
      h.Articles = items.length;
      for (const item of items) {
        const key = articleKey(item);
        if (!key || seen[key]) continue;
        seen[key] = true;
        newArticles.push({ 'Key': key, 'Seen': today, 'Title': item.title.slice(0, 200) });
        totals.articles++;
        const out = analyzeItem(item, q, now, lookback);
        if (!out.lead) { totals.rejected++; continue; }
        const lead = out.lead;
        const nameKey = normalizeName(lead.company);
        const existing = index.byName[nameKey];
        if (existing) {
          h.Duplicates++; totals.dupes++;
          const evid = lead.evidenceDate ? fmtDate_(lead.evidenceDate) : '';
          const extra = evid + ' [' + lead.signalType + '] ' + lead.headline + ' ' + lead.evidenceUrl;
          if (existing.pending) {
            // Found again in this same batch: note the second article on the row being added.
            if (existing.pending['Buying Signal'] !== lead.headline) {
              existing.pending.Notes = (existing.pending.Notes ? existing.pending.Notes + '\n' : '') + extra;
            }
          } else if (shouldResurface(existing, lead, resurfaceDays)) {
            existing.notes = (existing.notes ? existing.notes + '\n' : '') + extra;
            updateObject_(existing.tab, existing.row, {
              'Qualification': 'New Signal',
              'Last Signal Date': evid,
              'Last Updated': fmtDateTime_(now),
              'Notes': existing.notes,
            });
            existing.lastSignal = evid; existing.signalType = lead.signalType;
          }
          continue;
        }
        const tab = SEGMENT_TAB[lead.segment];
        const row = {
          'Lead ID': newLeadId_(), 'Company': lead.company, 'Website': '', 'Domain': '',
          'Segment': lead.segment, 'Industry': lead.industry, 'City': lead.city, 'Company Size': '',
          'Buying Signal': lead.headline, 'Signal Type': lead.signalType,
          'Evidence URL': lead.evidenceUrl, 'Evidence Date': lead.evidenceDate ? fmtDate_(lead.evidenceDate) : '',
          'Source': lead.source, 'Warehousing Need': lead.need, 'StowFlex Service': lead.service,
          'Decision Maker': '', 'Title': '', 'Business Email': '', 'Email Status': '',
          'Lead Score': lead.score, 'Qualification': lead.score >= minScore ? 'New' : 'Needs Review',
          'Outreach Status': 'Not Contacted', 'First Discovered': fmtDateTime_(now),
          'Last Signal Date': lead.evidenceDate ? fmtDate_(lead.evidenceDate) : '',
          'Last Updated': fmtDateTime_(now), 'Notes': '', 'Sellbird ID': '',
        };
        newLeads[tab].push(row);
        index.byName[nameKey] = { tab: tab, row: -1, pending: row, signalType: lead.signalType, lastSignal: row['Last Signal Date'], notes: '' };
        h.New++; totals.fresh++;
        totals.bySeg[lead.segment] = (totals.bySeg[lead.segment] || 0) + 1;
      }
      history.push(h);
    });

    Object.keys(newLeads).forEach((tab) => appendObjects_(tab, LEAD_HEADERS, newLeads[tab]));
    appendObjects_('_Articles', ARTICLE_HEADERS, newArticles);
    appendObjects_('Discovery History', HISTORY_HEADERS, history);
    if (trigger !== 'test') {
      setSetting_('cursor_date', today);
      setSetting_('cursor_index', cursor + batch.length);
    }
    addToSummary_(today, s, totals);
    const msg = fmtDateTime_(now) + ': ' + totals.searches + ' searches, ' + totals.articles +
      ' new articles, ' + totals.fresh + ' new leads, ' + totals.dupes + ' known, ' + totals.errors + ' errors';
    setSetting_('last_run', msg);
    return { ok: true, message: msg, done: trigger !== 'test' && cursor + batch.length >= queries.length };
  } finally {
    lock.releaseLock();
  }
}

function addToSummary_(today, s, t) {
  const sh = sheet_('Daily Summary', SUMMARY_HEADERS);
  const existing = rows_('Daily Summary').filter((r) => String(r.Date).slice(0, 10) === today)[0];
  const add = {
    'Searches': t.searches, 'Articles Scanned': t.articles, 'New Leads': t.fresh,
    'Duplicates': t.dupes, 'Manufacturers': t.bySeg['Manufacturer'] || 0,
    'Distributors': t.bySeg['Distributor'] || 0, 'E-commerce': t.bySeg['E-commerce & D2C'] || 0,
    'Rejected': t.rejected, 'Errors': t.errors,
  };
  if (existing) {
    const upd = {};
    Object.keys(add).forEach((k) => { upd[k] = (Number(existing[k]) || 0) + add[k]; });
    updateObject_('Daily Summary', existing._row, upd);
  } else {
    add['Date'] = today;
    add['Approved At'] = s.approved_date === today ? s.approved_at : '';
    appendObjects_('Daily Summary', SUMMARY_HEADERS, [add]);
  }
}

// ── API (web app) ─────────────────────────────────────────────────────────

const DASHBOARD_FIELDS = ['Qualification', 'Outreach Status', 'Notes', 'Company Size'];
const BRIDGE_FIELDS = ['Company', 'Website', 'Domain', 'Company Size', 'Decision Maker', 'Title',
  'Business Email', 'Email Status', 'Outreach Status', 'Sellbird ID', 'Lead Score', 'Qualification', 'Notes'];

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function authorized_(token) {
  const real = PropertiesService.getScriptProperties().getProperty('API_TOKEN') || '';
  if (!real || !token || String(token).length !== real.length) return false;
  let diff = 0;
  for (let i = 0; i < real.length; i++) diff |= real.charCodeAt(i) ^ String(token).charCodeAt(i);
  return diff === 0;
}

function doGet() {
  return json_({ ok: true, service: 'StowFlex Lead Engine', hint: 'POST with a token.' });
}

function doPost(e) {
  let body = {};
  try { body = JSON.parse(e.postData.contents || '{}'); } catch (err) { return json_({ ok: false, error: 'Bad JSON' }); }
  if (!authorized_(body.token)) return json_({ ok: false, error: 'Unauthorized' });
  try {
    return json_(handle_(body));
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

function findLead_(leadId) {
  for (const tab of LEAD_TABS) {
    const r = rows_(tab).filter((x) => x['Lead ID'] === leadId)[0];
    if (r) return { tab: tab, row: r };
  }
  return null;
}

function setInterested_(found, extra) {
  const r = found.row;
  const existing = rows_('Interested Leads').filter((x) => x['Lead ID'] === r['Lead ID'])[0];
  const obj = {
    'Lead ID': r['Lead ID'], 'Company': r.Company, 'Segment': r.Segment, 'City': r.City,
    'Contact': r['Decision Maker'], 'Email': r['Business Email'],
    'Reply Summary': extra['Reply Summary'] || '', 'Reply Date': extra['Reply Date'] || '',
    'Next Step': extra['Next Step'] || '', 'Updated': fmtDateTime_(new Date()),
  };
  if (existing) {
    const upd = { 'Updated': obj.Updated };
    ['Reply Summary', 'Reply Date', 'Next Step', 'Contact', 'Email'].forEach((k) => { if (obj[k]) upd[k] = obj[k]; });
    updateObject_('Interested Leads', existing._row, upd);
  } else {
    appendObjects_('Interested Leads', INTERESTED_HEADERS, [obj]);
  }
}

function applyLeadUpdate_(leadId, fields, allowed) {
  const found = findLead_(leadId);
  if (!found) return { ok: false, error: 'No lead ' + leadId };
  const clean = {};
  Object.keys(fields || {}).forEach((k) => { if (allowed.indexOf(k) >= 0) clean[k] = fields[k]; });
  if (clean.Domain) clean.Domain = normalizeDomain(clean.Domain);
  clean['Last Updated'] = fmtDateTime_(new Date());
  updateObject_(found.tab, found.row._row, clean);
  if (clean['Outreach Status'] === 'Interested') {
    found.row = Object.assign({}, found.row, clean);
    setInterested_(found, fields || {});
  }
  return { ok: true };
}

function handle_(body) {
  const action = body.action;
  if (action === 'data') {
    const leads = {};
    LEAD_TABS.forEach((t) => { leads[t] = rows_(t); });
    const s = settings_();
    return {
      ok: true,
      now: fmtDateTime_(new Date()),
      leads: leads,
      interested: rows_('Interested Leads'),
      summary: rows_('Daily Summary'),
      history: rows_('Discovery History').slice(-500),
      settings: rows_('Settings').map((r) => Object.assign(r, { Value: s[String(r.Key)] })),
      state: {
        today: today_(), approvedToday: s.approved_date === today_(),
        approvalRequired: String(s.approval_required).toUpperCase() === 'TRUE',
        paused: String(s.discovery_paused).toUpperCase() === 'TRUE',
        lastRun: s.last_run || '',
        cursor: s.cursor_date === today_() ? Number(s.cursor_index) || 0 : 0,
        totalSearches: buildQueries(String(s.cities || '').split(',').map((c) => c.trim()).filter(Boolean), 1).length,
      },
    };
  }
  if (action === 'approve') {
    setSetting_('approved_date', today_());
    setSetting_('approved_at', fmtDateTime_(new Date()));
    setSetting_('discovery_paused', 'FALSE');
    return { ok: true, message: 'Discovery approved for ' + today_() + '.' };
  }
  if (action === 'pause') { setSetting_('discovery_paused', 'TRUE'); return { ok: true, message: 'Discovery paused.' }; }
  if (action === 'resume') { setSetting_('discovery_paused', 'FALSE'); return { ok: true, message: 'Discovery resumed.' }; }
  if (action === 'runBatch') {
    const s = settings_();
    if (String(s.discovery_paused).toUpperCase() === 'TRUE') return { ok: false, error: 'Discovery is paused.' };
    if (!approvedToday_(s)) return { ok: false, error: 'Approve today\'s discovery first.' };
    return runBatch_('manual');
  }
  if (action === 'updateLead') return applyLeadUpdate_(body.leadId, body.fields, DASHBOARD_FIELDS);
  if (action === 'updateSetting') {
    if (EDITABLE_SETTINGS.indexOf(body.key) < 0) return { ok: false, error: 'That setting is not editable here.' };
    setSetting_(body.key, body.value);
    return { ok: true };
  }
  // ── Sellbird bridge ──
  if (action === 'pending') {
    const out = [];
    LEAD_TABS.forEach((t) => rows_(t).forEach((r) => {
      if (r.Qualification === 'Rejected') return;
      if (!r['Sellbird ID'] || !r.Website) out.push(r);
    }));
    return { ok: true, leads: out };
  }
  if (action === 'allLeads') {
    const out = [];
    LEAD_TABS.forEach((t) => rows_(t).forEach((r) => out.push(r)));
    return { ok: true, leads: out };
  }
  if (action === 'bridgeUpdate') {
    const results = (body.updates || []).map((u) => applyLeadUpdate_(u.leadId, u.fields, BRIDGE_FIELDS));
    return { ok: true, updated: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok) };
  }
  return { ok: false, error: 'Unknown action' };
}

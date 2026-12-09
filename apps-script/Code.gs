/**
 * StowFlex Lead Engine — Google Apps Script backend (free, always on).
 *
 * Bound to the "StowFlex Leads" Google Sheet. It:
 *   - keeps the Sheet as the lead database (tabs created by setup()),
 *   - discovers companies from Google News RSS (free, no key) with evidence,
 *   - runs only after you approve the day's discovery (Asia/Kolkata),
 *   - finds each company's website, and the email and phone it publishes there,
 *   - sends a prospect email only when you press Send on that lead in the dashboard,
 *     from your own Gmail, inside a daily limit, and records replies,
 *   - serves a token-protected JSON API for the dashboard and the Sellbird bridge.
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
  // Added later: always appended at the end so older sheets keep their columns.
  'Phone', 'Email Subject', 'Email Body', 'Sent At', 'Thread ID', 'Replied At', 'Reply Snippet', 'Score Breakdown',
];
const EMAIL_LOG_HEADERS = [
  'Time', 'Lead ID', 'Company', 'To', 'Subject', 'Status', 'Thread ID', 'Replied At', 'Reply Snippet',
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
  ['cities', 'Bangalore,Chennai,Hyderabad,Coimbatore,Mumbai,Pune,Delhi NCR,Kolkata', 'Target cities, comma separated.'],
  ['target_size', 'small', 'small: skip companies the news shows are large (big groups, multinationals, ₹100 crore+ deals). all: keep everyone.'],
  ['enrich_per_batch', '6', 'Companies per batch whose website, email and phone are looked up.'],
  ['sender_name', '', 'Your name, shown as the sender of prospect emails.'],
  ['email_signature', 'StowFlex by StowNest', 'Added under every prospect email.'],
  ['pitch_line', 'StowFlex (by StowNest) offers flexible warehousing, co-warehousing, inventory management and e-commerce fulfilment, without long leases.', 'One line about StowFlex used in draft emails.'],
  ['daily_send_limit', '20', 'Most prospect emails that can be sent in one day.'],
  ['sending_paused', 'FALSE', 'TRUE blocks every prospect email.'],
  ['queries_per_batch', '15', 'News searches per hourly batch.'],
  ['lookback_days', '45', 'Ignore news older than this.'],
  ['run_hours', '9-19', 'Hours (IST) when approved discovery may run.'],
  ['resurface_after_days', '30', 'A known company returns as New Signal when news is this much newer.'],
  ['min_score_qualified', '40', 'Leads below this score are marked Needs Review.'],
  ['notify_email', '', 'Where the 08:00 approval reminder goes. Blank = the Sheet owner.'],
  ['dashboard_url', '', 'Link included in the reminder email.'],
  ['cursor_date', '', 'Internal: day of the current discovery cycle.'],
  ['cursor_index', '0', 'Internal: next search in today\'s cycle.'],
  ['contact_sweep', '', 'Internal: progress of the background contact lookup.'],
  ['extra_cursor', '0', 'Internal: next search in the extra list used by Run a batch now.'],
  ['last_run', '', 'Internal: result of the last batch.'],
];
const EDITABLE_SETTINGS = [
  'cities', 'queries_per_batch', 'lookback_days', 'run_hours',
  'resurface_after_days', 'min_score_qualified', 'notify_email', 'dashboard_url',
  'target_size', 'enrich_per_batch', 'sender_name', 'email_signature', 'pitch_line', 'daily_send_limit',
];
const OLD_DEFAULT_CITIES = 'Bangalore,Chennai,Hyderabad,Coimbatore,Mumbai,Pune,Delhi NCR';

const CITY_ALIASES = {
  'Bangalore': ['bengaluru', 'bangalore'],
  'Chennai': ['chennai', 'sriperumbudur', 'hosur'],
  'Hyderabad': ['hyderabad', 'secunderabad'],
  'Coimbatore': ['coimbatore', 'tiruppur', 'tirupur'],
  'Mumbai': ['mumbai', 'navi mumbai', 'thane', 'bhiwandi'],
  'Pune': ['pune', 'chakan', 'talegaon', 'pimpri', 'ranjangaon'],
  'Delhi NCR': ['delhi', 'new delhi', 'gurugram', 'gurgaon', 'noida', 'greater noida', 'faridabad', 'ghaziabad', 'manesar'],
  'Kolkata': ['kolkata', 'calcutta', 'howrah'],
};
const CITY_QUERY = {
  'Bangalore': '(Bengaluru OR Bangalore)',
  'Chennai': 'Chennai',
  'Hyderabad': 'Hyderabad',
  'Coimbatore': '(Coimbatore OR Tiruppur)',
  'Mumbai': '(Mumbai OR Bhiwandi OR Thane)',
  'Pune': 'Pune',
  'Delhi NCR': '(Delhi OR Gurugram OR Noida)',
  'Kolkata': '(Kolkata OR Howrah)',
};

// Searches per segment; each runs once per city. Google News reads OR and quotes.
// Aimed at MSMEs and small brands: seed rounds, SME IPOs, first units, small distributors.
const SEGMENT_QUERIES = [
  ['E-commerce & D2C', '(D2C OR "homegrown brand" OR "consumer brand" OR startup) ("seed round" OR "pre-seed" OR "pre-Series A" OR "angel round" OR "Shark Tank")'],
  ['E-commerce & D2C', '(D2C OR "e-commerce brand" OR "online brand") (warehouse OR fulfilment OR "new store" OR "offline expansion" OR expands)'],
  ['Manufacturer', '(MSME OR SME OR startup OR "small manufacturer") ("new unit" OR "new factory" OR "manufacturing unit" OR "expands capacity" OR "new plant")'],
  ['Manufacturer', '"SME IPO" (expansion OR "manufacturing unit" OR warehouse OR "new plant" OR capacity)'],
  ['Distributor', '(distributor OR wholesaler OR "super stockist" OR "FMCG distribution") (expands OR "new warehouse" OR godown OR "distribution centre")'],
];

// More searches, for each press of "Run a batch now" once the day's searches are done.
// They rotate through every city and never repeat until the whole pool has run.
const EXTRA_QUERIES = [
  ['E-commerce & D2C', '(D2C OR "homegrown brand") ("Series A" OR raises OR funding) (snacks OR beverages OR skincare OR apparel OR "home decor" OR "pet food")'],
  ['E-commerce & D2C', '("homegrown brand" OR D2C OR "Indian brand") ("first store" OR "flagship store" OR "experience centre" OR "quick commerce" OR Blinkit OR Zepto)'],
  ['E-commerce & D2C', '(D2C OR startup OR brand) "Shark Tank India"'],
  ['E-commerce & D2C', '("Amazon seller" OR "Flipkart seller" OR "online seller" OR "e-commerce seller") (expands OR growth OR warehouse)'],
  ['Manufacturer', '(MSME OR "small scale") ("new facility" OR inaugurated OR "commences production" OR "production unit")'],
  ['Manufacturer', '("food processing" OR spices OR dairy OR bakery) ("new unit" OR "new plant" OR expands OR capacity)'],
  ['Manufacturer', '(garment OR textile OR apparel OR footwear) ("new unit" OR "manufacturing unit" OR expands) MSME'],
  ['Manufacturer', '(packaging OR plastic OR "auto components" OR electrical) (MSME OR SME) (expansion OR "new plant")'],
  ['Manufacturer', '("SME IPO" OR "NSE Emerge" OR "BSE SME") (listing OR raises OR proceeds)'],
  ['Manufacturer', '(ayurvedic OR herbal OR cosmetics OR nutraceutical) (manufacturer OR brand) (expands OR "new unit" OR funding)'],
  ['Distributor', '("FMCG distributor" OR dealer OR stockist OR "C&F agent") (appointed OR expands OR "new warehouse")'],
  ['Distributor', '("cold storage" OR godown OR "warehouse space") (leases OR "takes up" OR "new") (brand OR startup OR company)'],
  ['Distributor', '(exporter OR export) (MSME OR SME) ("new unit" OR expansion OR warehouse)'],
  ['E-commerce & D2C', '(D2C OR MSME OR startup) hiring (warehouse OR "supply chain" OR "operations manager")'],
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
const NON_PRODUCT_RE = /\b(power|electricity|discom|transmission|hvdc|grid|solar|wind|bess|battery storage|energy|oil|gas|refinery|cement|steel|mining|defen[cs]e|ammunition|weapons|firearms|aerospace|aero-?engine|mro|airline|airport|hotels?|hospitality|resort|hospitals?|clinic|healthcare services|gym|fitness|real estate|realty|housing|homes|workspace|co-?working|office space|it services|software|saas|technology hub|tech hub|delivery cent(er|re)|capability cent(er|re)|gcc|bank|banking|insurance|mutual fund|mfd|fintech|lending|travel|tourism|school|university|education|edtech|telecom|data cent(er|re)|chatgpt|ai-powered|industrial ai|ai startup|artificial intelligence|food delivery|ride-?hailing|quick delivery app|tequila|whisk(e)?y|spirits|liquor|wine|beer|brewery|distillery|restaurants?|cafe|qsr|cinema|films?|media|metro|smart city|loan|summit|conclave|expo)\b/i;

// Places outside the 7 target cities: a headline naming one (and no target city) is elsewhere.
const OTHER_PLACES_RE = /\b(goa|gujarat|ahmedabad|vadodara|surat|rajasthan|jaipur|west bengal|odisha|bhubaneswar|assam|guwahati|bihar|patna|lucknow|kanpur|uttar pradesh|punjab|ludhiana|chandigarh|himachal|uttarakhand|madhya pradesh|indore|bhopal|nagpur|nashik|aurangabad|kerala|kochi|kozhikode|trivandrum|thiruvananthapuram|visakhapatnam|vizag|andhra pradesh|nellore|sri city|tirupati|vijayawada|mysuru|mysore|mangaluru|mangalore|hubli|belagavi|madurai|trichy|tiruchirappalli|salem|kheda|nandesari|nuh|sanand|dholera|jharkhand|chhattisgarh|raipur|u\.k\.|britain|london|u\.s\.|us-based|usa|america|china|japan|germany|italy|france|spain|turkey|turkish|korea|korean|taiwan|swiss|switzerland|netherlands|dutch|sweden|denmark|israel|canada|europe|dubai|uae|saudi|singapore|bangladesh|dhaka|sri lanka|nepal|vietnam|thailand|africa|australia|czech|poland|hungary|mexico|brazil|indonesia|malaysia|philippines|kenya|nigeria|egypt|oman|qatar|kuwait|bahrain)\b/i;

// Company-name words that mean "makes things".
const MAKER_NAME_RE = /\b(foods?|pharma\w*|industries|textiles?|mills|labs?|laboratories|electronics|manufactur\w*|fabrics?|garments?|exports?|polymers?|plast\w*|chemicals?|agro|dairy|beverages?|snacks|spices|apparels?|knit\w*|furniture|cosmetics|healthcare products)\b/i;

// Warehousing and logistics providers are StowFlex's competitors, not buyers.
const COMPETITOR_RE = /\b(indospace|welspun one|esr|blackstone|horizon industrial|allcargo|delhivery|ecom express|shadowfax|xpressbees|blue dart|bluedart|mahindra logistics|tvs supply chain|tci|transport corporation|gati|safexpress|stellar value chain|prozo|holisol|warehousing (firm|company|developer|platform)|logistics (firm|company|provider|startup|platform|park)|industrial park|3pl)\b/i;

// Large groups and well-known brands run their own logistics.
const LARGE_RE = /^(rapido|zerodha|ola|uber|paytm|phonepe|michelin|omron|corning|parag milk|patanjali|haldiram|bikanervala|bikaji|wipro|jubilant|piramal|biocon|aurobindo|glenmark|torrent|zydus|alkem|mankind|titan|tanishq|raymond|arvind|page industries|trent|zara|decathlon|bridgestone|apollo tyres|mrf|ceat|panasonic|sony|philips|nokia|lenovo|dell|motorola|realme|oneplus|boat|lenskart|nykaa|mamaearth|honasa|sugar cosmetics|firstcry|meesho|myntra|ajio|jiomart|hyundai|tata|reliance|adani|mahindra|samsung|lg|pepsico|coca-cola|hul|hindustan unilever|itc|nestle|amazon|flipkart|walmart|apple|foxconn|maruti|toyota|honda|bajaj|godrej|dabur|britannia|parle|amul|larsen|l&t|jsw|vedanta|swiggy|zomato|zepto|blinkit|bigbasket|dmart|avenue supermarts|marico|emami|asian paints|sun pharma|cipla|dr reddy|lupin|siemens|bosch|schneider|abb|havells|voltas|whirlpool|haier|xiaomi|vivo|oppo|dixon|ikea|unilever|procter|p&g|colgate|henkel|danone|mondelez|kellogg|hershey|ford|kia|tvs|hero|ashok leyland|bharat|indian oil|ongc|nhai|udaan)\b/i;

// What the news itself says about size. Used to skip large companies (setting target_size).
const SMALL_RE = /\b(seed|pre-seed|pre-series a|angel (round|investors?|funding)|bootstrapped|start-?up|msme|homegrown|shark tank|sme ipo|first (store|unit|factory|warehouse|outlet))\b/i;
const FOREIGN_RE = /\b(japan|japanese|us-based|u\.s\.|american|german|germany|french|france|korean|korea|chinese|china|taiwan|taiwanese|swiss|swedish|dutch|british|uk-based|italian|global|multinational|mnc|new zealand|australian|singapore|european)\b|\bfirst (india|indian)\b|\benters india\b|\bindia (arm|unit|subsidiary)\b/i;
const LISTED_RE = /\b(shares?|stock|nse|bse|listed|market cap|q[1-4] results)\b/i;

/** Largest money figure in a headline, in ₹ crore (null if none). $1 million ≈ ₹8.5 crore. */
function rupeeCrore(text) {
  const re = /(₹|rs\.?|inr|\$|usd)\s*([\d,]+(?:\.\d+)?)\s*-?\s*(crore|cr|lakh|lakhs|mn|million|bn|billion)\b/gi;
  let m; let best = null;
  while ((m = re.exec(String(text || ''))) !== null) {
    const n = Number(m[2].replace(/,/g, ''));
    const unit = m[3].toLowerCase();
    const usd = /\$|usd/i.test(m[1]);
    let cr = unit === 'crore' || unit === 'cr' ? n : /^lakh/.test(unit) ? n / 100 : /^(mn|million)$/.test(unit) ? n * (usd ? 8.5 : 0.1) : n * (usd ? 8500 : 100);
    if (best === null || cr > best) best = cr;
  }
  return best;
}

/** ['Small'|'Large'|'', why] from the headline and name only: never a guess beyond the news. */
function sizeHint(headline, company) {
  const h = String(headline || '');
  const amt = rupeeCrore(h);
  if (LARGE_RE.test(company || '')) return ['Large', 'well-known large company'];
  if (/\bsme ipo\b/i.test(h)) return ['Small', 'SME IPO in the news'];
  if (amt !== null && amt >= 100) return ['Large', '₹' + Math.round(amt) + ' crore in the news'];
  if (FOREIGN_RE.test(h)) return ['Large', 'foreign or multinational company'];
  if (LISTED_RE.test(h)) return ['Large', 'listed company'];
  const small = SMALL_RE.exec(h);
  if (small) return ['Small', small[0].toLowerCase() + ' in the news'];
  if (amt !== null && amt < 50) return ['Small', '₹' + (Math.round(amt * 10) / 10) + ' crore round in the news'];
  return ['', ''];
}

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
  subject = subject.replace(/\s+(SME\s+)?IPO\b.*$/i, '').trim();
  // "Ultraviolette's new plant will..." -> "Ultraviolette"
  subject = subject.replace(/'s\s+[a-z].*$/, '').trim();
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
  // "Life science distributor": a description, not a name.
  if (/\b(distributor|manufacturer|maker|brand|company|firm|startup|start-up|player|retailer|exporter|supplier)s?$/i.test(subject) && /^[A-Z][a-z]+(\s+[a-z]+)+$/.test(subject)) return '';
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

/**
 * The score, out of 100, as the reasons that make it up: [[reason, points]].
 *   Buying signal (what the news says)    20-35
 *   How recent the news is                 0-15
 *   City named in the news (or search)     5-10
 *   Small company / MSME in the news       +10   (large: -25)
 *   Clear industry                          +5
 *   Contacts found later on its website    up to +25 (website 5, email 10, phone 5, person 5)
 */
function scoreParts(lead, now) {
  const parts = [];
  parts.push([String(lead.signalType || 'Signal') + ' news', lead.signalStrength || 0]);
  const age = lead.evidenceDate ? ageDays(lead.evidenceDate, now) : null;
  if (age === null) parts.push(['News date unknown', 0]);
  else parts.push(['News ' + age + ' days old', age <= 14 ? 15 : age <= 30 ? 10 : age <= 90 ? 5 : 0]);
  if (lead.city) parts.push(lead.cityFromHeadline ? [lead.city + ' named in the news', 10] : [lead.city + ' from the search, not the headline', 5]);
  if (lead.size === 'Small') parts.push(['Small company in the news', 10]);
  if (lead.size === 'Large') parts.push(['Large company', -25]);
  if (lead.industry && !/^(Consumer Goods|Consumer Brand|Wholesale & Distribution)$/.test(lead.industry)) parts.push(['Clear industry (' + lead.industry + ')', 5]);
  if (lead.website) parts.push(['Website found', 5]);
  if (lead.email) parts.push(['Email found', 10]);
  return parts;
}
function scoreText(parts) {
  return parts.map((p) => p[0] + ' ' + (p[1] >= 0 ? '+' : '') + p[1]).join(' · ');
}
function scoreLead(lead, now) {
  const s = scoreParts(lead, now).reduce((t, p) => t + p[1], 0);
  return Math.max(0, Math.min(100, s));
}

/**
 * Turn one news item into a lead, or explain why not: {lead} or {reject}.
 * query = {segment, city, text}.
 */
function analyzeItem(item, query, now, lookbackDays, targetSize) {
  const headline = cleanHeadline(item.title, item.source);
  if (!headline) return { reject: 'empty' };
  const date = item.pubDate ? new Date(item.pubDate) : null;
  if (date && !isNaN(date) && ageDays(date, now) > lookbackDays) return { reject: 'old' };
  if (NOISE_RE.test(headline) && !/\bsme ipo\b/i.test(headline)) return { reject: 'noise' };
  const signal = classifySignal(headline);
  if (!signal) return { reject: 'no signal' };
  const company = extractCompany(headline);
  if (!company) return { reject: 'no company' };
  if (/\b(ventures|capital|fund|partners|angels|investors?|vc)\b[^.]{0,60}\binvests?\b|,[^,]{0,40}\binvests?\b/i.test(headline)) return { reject: 'investor news' };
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
  const size = sizeHint(headline, company);
  if (size[0] === 'Large' && String(targetSize || 'small').toLowerCase() !== 'all') return { reject: 'large company' };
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
    size: size[0],
    sizeNote: size[0] ? size[0] + ' (' + size[1] + ')' : '',
  };
  lead.score = scoreLead(lead, now);
  lead.scoreWhy = scoreText(scoreParts(lead, now));
  return { lead: lead };
}

/** Every (segment, city) search for one day, in a fixed order. */
function buildQueries(cities, lookbackDays, templates) {
  const out = [];
  for (const [segment, text] of (templates || SEGMENT_QUERIES)) {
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

// ── Contact finding: pure helpers (the company's own website, free) ─────────

// Sites that write ABOUT companies: never a company's own website.
const MEDIA_DOMAIN_RE = /(^|\.)(news|times|hindu|thehindu|economictimes|indiatimes|livemint|business-standard|moneycontrol|financialexpress|thehindubusinessline|inc42|yourstory|entrackr|vccircle|indianretailer|zaubacorp|tofler|thecompanycheck|instafinancials|ambitionbox|glassdoor|naukri|indeed|linkedin|crunchbase|tracxn|zoominfo|wikipedia|facebook|instagram|twitter|youtube|amazon|flipkart|indiamart|justdial|tradeindia|exportersindia|medium|bloomberg|reuters|cnbctv18|ndtv|businesstoday|forbesindia|fortuneindia|prnewswire|businesswire|google|godaddy|sedo|dan|afternic|hugedomains)\./i;
const FREE_MAIL_RE = /@(gmail|yahoo|ymail|rediffmail|outlook|hotmail|live)\.(com|co\.in|in)$/i;
const INDIA_RE = /\bindia\b|bengaluru|bangalore|chennai|hyderabad|coimbatore|mumbai|pune|delhi|gurugram|gurgaon|noida|kolkata|\+91|₹|gstin/i;
const PARKED_RE = /domain (is )?for sale|buy this domain|parked free|this domain may be for sale|website coming soon|under construction/i;
const LEGAL_WORDS = ['pvt', 'private', 'ltd', 'limited', 'llp', 'inc', 'the', 'co', 'company'];
const GENERIC_WORDS = LEGAL_WORDS.concat(['india', 'group', 'and', 'of', 'industries', 'brand', 'foods', 'pharma', 'labs']);

function siteWords(name) {
  return String(name || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean);
}

/** Likely domains for a name, most likely first, on .com, .in and .co.in. */
function domainGuesses(name) {
  const full = siteWords(name).filter((w) => LEGAL_WORDS.indexOf(w) < 0);
  const core = full.filter((w) => GENERIC_WORDS.indexOf(w) < 0 && w.length > 1);
  const stems = [];
  [full, full.filter((w) => w !== 'india'), core, full.slice(0, 2), core.slice(0, 1)].forEach((ws) => {
    const st = ws.join('');
    if (st.length >= 4 && stems.indexOf(st) < 0) stems.push(st);
  });
  const out = [];
  stems.forEach((st) => ['.com', '.in', '.co.in'].forEach((t) => out.push(st + t)));
  if (stems.length) out.push(stems[0] + 'india.com', stems[0] + '.co', 'get' + stems[0] + '.com', 'the' + stems[0] + '.com');
  if (full.length > 1) out.push(full.join('-') + '.com', full.join('-') + '.in');
  return out.filter((d, i) => out.indexOf(d) === i);
}

/** The company's whole name, in order, appears in the page text ("India" optional). */
function nameOnPage(name, text) {
  const words = siteWords(name).filter((w) => ['pvt', 'private', 'ltd', 'limited', 'llp', 'inc', 'the'].indexOf(w) < 0);
  const tries = [words, words.filter((w) => w !== 'india')];
  return tries.some((ws) => ws.length && new RegExp('\\b' + ws.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\W_]*') + '\\b').test(text));
}

function htmlToText(html) {
  return decodeEntities(String(html || '').slice(0, 400000)
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').toLowerCase();
}

/** Cloudflare hides emails as hex XOR'd with the first byte. */
function decodeCfEmail(hex) {
  const key = parseInt(hex.substr(0, 2), 16);
  let out = '';
  for (let i = 2; i + 1 < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.substr(i, 2), 16) ^ key);
  return out;
}

/** Emails a page publishes: the company's own domain first (sales@, info@ ahead), then free mailboxes. */
function findEmails(html, domain) {
  const raw = String(html || '');
  const found = [];
  const add = (e) => {
    e = String(e || '').toLowerCase().replace(/^mailto:/, '').split('?')[0].replace(/^[^a-z0-9]+|[^a-z]+$/g, '');
    if (e && found.indexOf(e) < 0) found.push(e);
  };
  (raw.match(/data-cfemail="[0-9a-f]+"/gi) || []).forEach((m) => add(decodeCfEmail(m.split('"')[1])));
  (raw.match(/email-protection#[0-9a-f]+/gi) || []).forEach((m) => add(decodeCfEmail(m.split('#')[1])));
  const text = decodeEntities(raw).replace(/\s*[\[(]\s*at\s*[\])]\s*/gi, '@').replace(/\s*[\[(]\s*dot\s*[\])]\s*/gi, '.');
  (text.match(/[a-z0-9][a-z0-9._%+-]{0,40}@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,6}/gi) || []).forEach(add);
  const base = normalizeDomain(domain);
  const ok = found.filter((e) => /^[^@\s]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(e) &&
    !/\.(png|jpe?g|gif|svg|webp|css|js)$/.test(e) &&
    !/@(example|domain|sentry|wixpress|sentry-next|yourdomain|email)\./.test(e) &&
    !/^(no-?reply|donotreply|privacy|abuse|webmaster|postmaster|dpo|grievance)/.test(e));
  const own = ok.filter((e) => { const d = e.split('@')[1]; return d === base || d.slice(-(base.length + 1)) === '.' + base; });
  const free = ok.filter((e) => FREE_MAIL_RE.test(e));
  const rank = (e) => (/^(sales|business|enquir|inquir)/.test(e) ? 0 : /^(info|contact|hello|connect)/.test(e) ? 1 : /^(support|care|order)/.test(e) ? 2 : 3);
  return own.sort((a, b) => rank(a) - rank(b)).concat(free);
}

/** Indian phone numbers a page publishes (tel: links first), as "+91 XXXXXXXXXX". */
function findPhones(html) {
  const raw = String(html || '');
  const out = [];
  const add = (p) => {
    let d = String(p).replace(/[^\d]/g, '');
    if (d.length === 12 && d.indexOf('91') === 0) d = d.slice(2);
    if (d.length === 11 && d.charAt(0) === '0') d = d.slice(1);
    if (d.length !== 10 || /^(\d)\1+$/.test(d)) return;
    const n = '+91 ' + d;
    if (out.indexOf(n) < 0) out.push(n);
  };
  (raw.match(/href=["']tel:[^"']+/gi) || []).forEach((m) => add(m.replace(/^href=["']tel:/i, '')));
  (htmlToText(raw).match(/(\+91[\s-]?|\b0)?[6-9]\d{4}[\s-]?\d{5}\b/g) || []).forEach(add);
  return out.slice(0, 2);
}

/** Links on a page that lead to its contact page, on the same site. */
function contactLinks(html, domain) {
  const out = [];
  const re = /href=["']([^"'#]*(contact|reach-us|get-in-touch|enquiry)[^"'#]*)["']/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null && out.length < 2) {
    let u = m[1];
    if (/^\/\//.test(u)) u = 'https:' + u;
    else if (!/^https?:/i.test(u)) u = 'https://' + domain + (u.charAt(0) === '/' ? '' : '/') + u;
    if (normalizeDomain(u) === domain && out.indexOf(u) < 0) out.push(u);
  }
  if (!out.length) out.push('https://' + domain + '/contact-us', 'https://' + domain + '/contact');
  return out;
}

// Decision-maker titles, best first. A name is kept only when the page puts it right next to one.
const PERSON_TITLES = [
  ['founder & ceo', 'Founder & CEO'], ['co-founder & ceo', 'Co-founder & CEO'], ['founder and ceo', 'Founder & CEO'],
  ['managing director', 'Managing Director'], ['proprietor', 'Proprietor'], ['owner', 'Owner'], ['chairman', 'Chairman'],
  ['co-founder', 'Co-founder'], ['cofounder', 'Co-founder'], ['founder', 'Founder'], ['ceo', 'CEO'],
  ['director', 'Director'], ['partner', 'Partner'], ['head of operations', 'Head of Operations'],
  ['supply chain head', 'Supply Chain Head'], ['head of supply chain', 'Head of Supply Chain'],
];
const NOT_A_NAME = /^(our|the|meet|about|team|contact|home|read|view|more|managing|director|founder|chairman|owner|board|message|from|with|and|we|us|india|private|limited|pvt|ltd|mr|mrs|ms|dr|shri|smt)$/i;

/** People a page names next to a decision-maker title: [{name, title}], best title first. */
function findPeople(html, company) {
  // A "name" that shares a word with the company ("Blur India, Owner") is the brand, not a person.
  const brand = String(company || '').toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 3);
  const text = decodeEntities(String(html || '').slice(0, 400000)
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(br|p|div|li|h[1-6]|td|span|strong|b)[^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ');
  const NAME = "((?:(?:Mr|Mrs|Ms|Dr|Shri|Smt)\\.?\\s+)?[A-Z][a-z]+(?:\\s+[A-Z]\\.?)?(?:\\s+[A-Z][a-z]+){1,2})";
  const found = [];
  const add = (raw, label, rank) => {
    const name = raw.replace(/^(Mr|Mrs|Ms|Dr|Shri|Smt)\.?\s+/i, '').trim();
    const words = name.split(/\s+/);
    if (words.length < 2 || words.some((w) => NOT_A_NAME.test(w.replace(/\.$/, '')))) return;
    if (words.some((w) => brand.indexOf(w.toLowerCase()) >= 0)) return;
    if (!/^[A-Z]/.test(name) || words.some((w) => w.length > 15)) return;
    if (!found.some((f) => f.name === name)) found.push({ name: name, title: label, rank: rank });
  };
  // "Name, Title" (the usual team card) first, for every title; "Title: Name" only for names not yet seen.
  const pass = [[], []];
  PERSON_TITLES.forEach(([key, label], rank) => {
    // The title in any case, the name in Title Case: only the title is case-blind.
    const t = key.split('').map((ch) => (/[a-z]/.test(ch) ? '[' + ch + ch.toUpperCase() + ']' : ch)).join('')
      .replace(/&/g, '(?:&|[aA][nN][dD])').replace(/\s+/g, '\\s+');
    const res = [
      new RegExp(NAME + '\\s*(?:[,\\-–|:(]|\\|)?\\s*(?:\\|\\s*)?(?:[tT]he\\s+)?' + t + '\\b', 'g'),
      new RegExp('\\b' + t + '\\s*(?:[,\\-–|:]|\\|)?\\s*(?:\\|\\s*)?' + NAME, 'g'),
    ];
    res.forEach((re, i) => {
      let m;
      while ((m = re.exec(text)) !== null) pass[i].push([m[1], label, rank]);
    });
  });
  pass[0].concat(pass[1]).forEach((p) => add(p[0], p[1], p[2]));
  const by = new RegExp('[fF]ounded\\s+by\\s+' + NAME + '(?:\\s+and\\s+' + NAME + ')?', 'g');
  let fm;
  while ((fm = by.exec(text)) !== null) { add(fm[1], 'Founder', 9); if (fm[2]) add(fm[2], 'Founder', 9); }
  return found.sort((a, b) => a.rank - b.rank).slice(0, 3).map((f) => ({ name: f.name, title: f.title }));
}

/** Links to a site's about, team or leadership page, on the same site. */
function aboutLinks(html, domain) {
  const out = [];
  const re = /href=["']([^"'#]*(about|team|leadership|founder|our-story|who-we-are|management)[^"'#]*)["']/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null && out.length < 2) {
    let u = m[1];
    if (/^\/\//.test(u)) u = 'https:' + u;
    else if (!/^https?:/i.test(u)) u = 'https://' + domain + (u.charAt(0) === '/' ? '' : '/') + u;
    if (normalizeDomain(u) === domain && out.indexOf(u) < 0) out.push(u);
  }
  if (!out.length) out.push('https://' + domain + '/about-us', 'https://' + domain + '/about');
  return out;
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
        .setFontWeight('bold').setBackground('#eef0fb');
      sh.setFrozenRows(1);
    } else {
      // Columns added in later versions go on the end of an existing tab.
      first.forEach((h, i) => {
        if (h === '' && headers[i]) sh.getRange(1, i + 1).setValue(headers[i]).setFontWeight('bold').setBackground('#eef0fb');
      });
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
  sheet_('Email Log', EMAIL_LOG_HEADERS);
  const st = sheet_('Settings', SETTINGS_HEADERS);
  const have = settings_();
  DEFAULT_SETTINGS.filter((r) => have[r[0]] === undefined).forEach((r) => st.appendRow(r));
  repairSettings_();
  if (String(have.cities || '').replace(/\s/g, '') === OLD_DEFAULT_CITIES) {
    setSetting_('cities', DEFAULT_SETTINGS.filter((r) => r[0] === 'cities')[0][1]);
  }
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

/**
 * Run by hand to start over: removes every lead, the Interested list, the
 * record of articles already read and the discovery history, and restarts
 * today's searches. Settings, approval and the Email Log stay.
 * The Sheet's version history (File > Version history) can bring them back.
 */
function resetLeads() {
  const tabs = LEAD_TABS.concat(['Interested Leads', '_Articles', 'Discovery History']);
  let removed = 0;
  tabs.forEach((name) => {
    const sh = ss_().getSheetByName(name);
    if (!sh || sh.getLastRow() < 2) return;
    if (LEAD_TABS.indexOf(name) >= 0) removed += sh.getLastRow() - 1;
    sh.deleteRows(2, sh.getLastRow() - 1);
  });
  setSetting_('cursor_index', '0');
  Logger.log('Removed ' + removed + ' leads. New ones come with the next batch (hourly 09:00-19:00 after approval), or press Run a batch now.');
}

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
  const link = s.dashboard_url ? '\n\nApprove here: ' + s.dashboard_url : '\n\nOpen your StowFlex dashboard and press Approve today.';
  MailApp.sendEmail(to, 'StowFlex: approve today\'s lead discovery?',
    'Discovery is waiting for your approval for ' + today_() + '.' + link +
    '\n\nNothing runs until you press Approve today. Prospect emails go only when you press Send on a lead.');
}

/** Hourly: one batch of searches, only on an approved, unpaused day. */
function hourlyDiscovery() {
  try { checkReplies_(); } catch (err) { console.log('Reply check failed: ' + err); }
  const s = settings_();
  if (String(s.discovery_paused).toUpperCase() === 'TRUE') return;
  if (!approvedToday_(s) || !withinRunHours_(s)) return;
  migrateSettings_();
  const out = runBatch_('schedule');
  // Searches done for the day: keep finding contacts for leads that still lack them.
  if (out && out.done) withLock_(() => enrichLeads_(Math.max(Number(s.enrich_per_batch) || 0, 15), Date.now() + 270000));
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return { ok: false, error: 'Busy, try again in a minute.' };
  try { return fn(); } finally { lock.releaseLock(); }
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

function runBatch_(trigger, maxQueries, opts) {
  opts = opts || {};
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return { ok: false, error: 'A batch is already running.' };
  try {
    const started = Date.now();
    const s = settings_();
    const now = new Date();
    const today = today_();
    const lookback = Number(s.lookback_days) || 45;
    const cities = String(s.cities || '').split(',').map((c) => c.trim()).filter(Boolean);
    const queries = buildQueries(cities, lookback, opts.extra ? EXTRA_QUERIES : null);
    let cursor = opts.extra ? (Number(s.extra_cursor) || 0) % queries.length
      : s.cursor_date === today ? Number(s.cursor_index) || 0 : 0;
    if (!opts.extra && trigger !== 'test' && cursor >= queries.length) {
      return { ok: true, done: true, fresh: 0, ids: [], message: 'Today\'s searches are all done.' };
    }
    const n = maxQueries || Number(s.queries_per_batch) || 15;
    const batch = trigger === 'test' ? queries.slice(0, n)
      : opts.extra ? queries.concat(queries).slice(cursor, cursor + Math.min(n, queries.length))
      : queries.slice(cursor, cursor + n);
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
    const totals = { searches: 0, articles: 0, fresh: 0, dupes: 0, rejected: 0, errors: 0, bySeg: {}, ids: [] };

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
        const out = analyzeItem(item, q, now, lookback, s.target_size);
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
          'Segment': lead.segment, 'Industry': lead.industry, 'City': lead.city, 'Company Size': lead.sizeNote,
          'Buying Signal': lead.headline, 'Signal Type': lead.signalType,
          'Evidence URL': lead.evidenceUrl, 'Evidence Date': lead.evidenceDate ? fmtDate_(lead.evidenceDate) : '',
          'Source': lead.source, 'Warehousing Need': lead.need, 'StowFlex Service': lead.service,
          'Decision Maker': '', 'Title': '', 'Business Email': '', 'Email Status': '',
          'Lead Score': lead.score, 'Qualification': lead.score >= minScore ? 'New' : 'Needs Review',
          'Outreach Status': 'Not Contacted', 'First Discovered': fmtDateTime_(now),
          'Last Signal Date': lead.evidenceDate ? fmtDate_(lead.evidenceDate) : '',
          'Last Updated': fmtDateTime_(now), 'Notes': '', 'Sellbird ID': '',
          'Phone': '', 'Email Subject': '', 'Email Body': '', 'Sent At': '', 'Thread ID': '',
          'Replied At': '', 'Reply Snippet': '', 'Score Breakdown': lead.scoreWhy,
        };
        newLeads[tab].push(row);
        index.byName[nameKey] = { tab: tab, row: -1, pending: row, signalType: lead.signalType, lastSignal: row['Last Signal Date'], notes: '' };
        h.New++; totals.fresh++; totals.ids.push(row['Lead ID']);
        totals.bySeg[lead.segment] = (totals.bySeg[lead.segment] || 0) + 1;
      }
      history.push(h);
    });

    Object.keys(newLeads).forEach((tab) => appendObjects_(tab, LEAD_HEADERS, newLeads[tab]));
    appendObjects_('_Articles', ARTICLE_HEADERS, newArticles);
    appendObjects_('Discovery History', HISTORY_HEADERS, history);
    if (opts.extra) setSetting_('extra_cursor', (cursor + batch.length) % queries.length);
    else if (trigger !== 'test') {
      setSetting_('cursor_date', today);
      setSetting_('cursor_index', cursor + batch.length);
    }
    addToSummary_(today, s, totals);
    // Then find websites, emails and phones, within the time Apps Script allows.
    let contacts = { checked: 0, found: 0, emails: 0, people: 0 };
    if (trigger !== 'test' && !opts.noContacts) {
      const per = trigger === 'manual' ? 3 : Number(s.enrich_per_batch) || 6;
      contacts = enrichLeads_(per, started + (trigger === 'manual' ? 120000 : 270000));
    }
    const msg = fmtDateTime_(now) + ': ' + totals.searches + ' searches, ' + totals.articles +
      ' new articles, ' + totals.fresh + ' new leads, ' + totals.dupes + ' known, ' + totals.errors + ' errors' +
      (contacts.checked ? '; contacts: ' + contacts.found + ' of ' + contacts.checked + ' websites, ' + contacts.emails + ' emails, ' + contacts.people + ' names' : '');
    setSetting_('last_run', msg);
    return { ok: true, message: msg, fresh: totals.fresh, ids: totals.ids, searches: totals.searches,
      done: !opts.extra && trigger !== 'test' && cursor + batch.length >= queries.length };
  } finally {
    lock.releaseLock();
  }
}

/**
 * One press of "Run a batch now": search (today's list first, then the extra pool)
 * until at least 5 new leads or about 2.5 minutes, then look up the new leads'
 * websites, emails and phones in the time left. Stays inside Apps Script's 6-minute limit.
 */
function manualRun_() {
  migrateSettings_();
  const started = Date.now();
  let fresh = 0, searches = 0, ids = [];
  const first = runBatch_('manual', 15, { noContacts: true });
  if (first.ok === false) return first;
  fresh += first.fresh || 0; searches += first.searches || 0; ids = ids.concat(first.ids || []);
  for (let round = 0; fresh < 5 && round < 8 && Date.now() - started < 120000; round++) {
    const out = runBatch_('manual', 12, { extra: true, noContacts: true });
    if (out.ok === false) break;
    fresh += out.fresh || 0; searches += out.searches || 0; ids = ids.concat(out.ids || []);
  }
  // Their contacts: a quick look now for the newest, the rest in the background.
  const c = withLock_(() => enrichLeads_(ids.length, Math.min(started + 200000, Date.now() + 60000), ids));
  const contacts = c && c.ok !== false ? c : { checked: 0, found: 0, emails: 0, people: 0 };
  startContactSweep_();
  const msg = fmtDateTime_(new Date()) + ': ' + searches + ' searches, ' + fresh + ' new leads' +
    '; contacts so far: ' + contacts.emails + ' emails from ' + contacts.found + ' websites, the rest are being looked up';
  setSetting_('last_run', msg);
  return { ok: true, message: msg };
}

/** Settings added or renamed since a Sheet was set up; cheap enough to run before every batch. */
function migrateSettings_() {
  const have = settings_();
  const st = sheet_('Settings', SETTINGS_HEADERS);
  DEFAULT_SETTINGS.filter((r) => have[r[0]] === undefined).forEach((r) => {
    st.appendRow(r);
    st.getRange(st.getLastRow(), 2).setNumberFormat('@').setValue(r[1]);
  });
  if (String(have.cities || '').replace(/\s/g, '') === OLD_DEFAULT_CITIES) {
    setSetting_('cities', DEFAULT_SETTINGS.filter((r) => r[0] === 'cities')[0][1]);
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

// ── Contact finding: fetching (runs inside batches) ──────────────────────────

const UA = 'Mozilla/5.0 (compatible; StowFlex lead research)';

/** One page, following up to 3 redirects ourselves so we know the final site. */
function fetchPage_(url) {
  let u = url;
  for (let hop = 0; hop < 4; hop++) {
    let res;
    try {
      res = UrlFetchApp.fetch(u, { muteHttpExceptions: true, followRedirects: false, validateHttpsCertificates: false, headers: { 'User-Agent': UA } });
    } catch (err) { return null; }
    const code = res.getResponseCode();
    if (code >= 300 && code < 400) {
      const h = res.getAllHeaders();
      let loc = h.Location || h.location;
      if (Array.isArray(loc)) loc = loc[0];
      if (!loc) return null;
      u = /^https?:/i.test(loc) ? loc : u.replace(/^(https?:\/\/[^\/]+).*$/, '$1') + (loc.charAt(0) === '/' ? '' : '/') + loc;
      continue;
    }
    if (code !== 200) return null;
    try { return { url: u, html: res.getContentText().slice(0, 400000) }; } catch (err) { return null; }
  }
  return null;
}

/** The company's own site: a guessed domain whose homepage names the company and India. */
function findSite_(name, deadline) {
  for (const d of domainGuesses(name).slice(0, 12)) {
    if (Date.now() > deadline) return null;
    const page = fetchPage_('https://' + d);
    if (!page) continue;
    const final = normalizeDomain(page.url);
    if (!final || MEDIA_DOMAIN_RE.test(final)) continue;
    const text = htmlToText(page.html);
    if (PARKED_RE.test(text)) continue;
    const indian = /\.in$/.test(final) || INDIA_RE.test(text);
    if (nameOnPage(name, text) && indian) return { domain: final, url: 'https://' + final, html: page.html };
  }
  return null;
}

/** Website, published email and phone for the best leads that have none yet. */
/** Leads whose website hasn't been looked for in the last 14 days. */
function contactCandidates_() {
  const today = today_();
  const cands = [];
  LEAD_TABS.forEach((tab) => rows_(tab).forEach((r) => {
    if (r.Website || r.Qualification === 'Rejected') return;
    const m = /\[site-check (\d{4}-\d{2}-\d{2})\]/.exec(String(r.Notes || ''));
    if (m && (new Date(today) - new Date(m[1])) / 864e5 < 14) return;
    cands.push({ tab: tab, r: r });
  }));
  return cands;
}

/**
 * Look up contacts for every lead that needs it, in the background: each run works
 * for up to 5 minutes, then schedules the next one a minute later until none are left.
 * The dashboard's Find contacts button only starts it, so it never waits.
 */
function startContactSweep_() {
  const left = contactCandidates_().length;
  if (!left) return { ok: true, message: 'Every company has already been checked. New leads are checked as they come in.' };
  ScriptApp.getProjectTriggers().filter((t) => t.getHandlerFunction() === 'contactSweep').forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('contactSweep').timeBased().after(20 * 1000).create();
  setSetting_('contact_sweep', 'Looking up ' + left + ' companies (started ' + fmtDateTime_(new Date()) + ')');
  return { ok: true, message: 'Looking up contacts for ' + left + ' companies in the background, about ' + Math.max(1, Math.ceil(left / 15) * 6) + ' minutes. Press Refresh to see them come in.' };
}
function contactSweep() {
  ScriptApp.getProjectTriggers().filter((t) => t.getHandlerFunction() === 'contactSweep').forEach((t) => ScriptApp.deleteTrigger(t));
  const out = withLock_(() => enrichLeads_(60, Date.now() + 300000));
  const left = contactCandidates_().length;
  if (left > 0) {
    ScriptApp.newTrigger('contactSweep').timeBased().after((out && out.ok === false ? 120 : 60) * 1000).create();
    setSetting_('contact_sweep', 'Looking up contacts: ' + left + ' companies left (' + fmtDateTime_(new Date()) + ')');
  } else {
    setSetting_('contact_sweep', 'All companies checked (' + fmtDateTime_(new Date()) + ')');
  }
}

function enrichLeads_(limit, deadline, firstIds) {
  const today = today_();
  const cands = contactCandidates_();
  const first = (id) => ((firstIds || []).indexOf(id) >= 0 ? 1 : 0);
  cands.sort((a, b) => first(b.r['Lead ID']) - first(a.r['Lead ID']) || (Number(b.r['Lead Score']) || 0) - (Number(a.r['Lead Score']) || 0));
  const out = { checked: 0, found: 0, emails: 0, people: 0 };
  for (const c of cands.slice(0, limit)) {
    if (Date.now() > deadline) break;
    out.checked++;
    const r = c.r;
    const site = findSite_(r.Company, deadline);
    const upd = { 'Last Updated': fmtDateTime_(new Date()) };
    let note;
    if (site) {
      out.found++;
      let emails = findEmails(site.html, site.domain);
      let phones = findPhones(site.html);
      if (!emails.length || !phones.length) {
        for (const u of contactLinks(site.html, site.domain)) {
          if (Date.now() > deadline) break;
          const page = fetchPage_(u);
          if (!page) continue;
          findEmails(page.html, site.domain).forEach((e) => { if (emails.indexOf(e) < 0) emails.push(e); });
          findPhones(page.html).forEach((ph) => { if (phones.indexOf(ph) < 0) phones.push(ph); });
          if (emails.length) break;
        }
      }
      // The person: homepage first, then the about/team page.
      let people = findPeople(site.html, r.Company);
      if (!people.length && !r['Decision Maker']) {
        for (const u of aboutLinks(site.html, site.domain)) {
          if (Date.now() > deadline) break;
          const page = fetchPage_(u);
          if (!page) continue;
          people = findPeople(page.html, r.Company);
          findEmails(page.html, site.domain).forEach((e) => { if (emails.indexOf(e) < 0) emails.push(e); });
          if (people.length) break;
        }
      }
      if (people.length && !r['Decision Maker']) {
        out.people++;
        upd['Decision Maker'] = people[0].name;
        upd.Title = people[0].title;
      }
      upd.Website = site.url;
      upd.Domain = site.domain;
      if (emails.length && !r['Business Email']) {
        out.emails++;
        upd['Business Email'] = emails[0];
        upd['Email Status'] = FREE_MAIL_RE.test(emails[0]) ? 'on site (free mailbox)' : 'on site';
      }
      if (phones.length && !r.Phone) upd.Phone = "'" + phones.slice(0, 2).join(' / ');
      // Points only for what this check newly found, so a re-check never counts twice.
      const gain = [];
      if (!r.Website) gain.push(['Website found', 5]);
      if (emails.length && !r['Business Email']) gain.push(['Email found', 10]);
      if (phones.length && !r.Phone) gain.push(['Phone found', 5]);
      if (people.length && !r['Decision Maker']) gain.push(['Person named (' + people[0].title + ')', 5]);
      if (gain.length) {
        upd['Lead Score'] = Math.min(100, (Number(r['Lead Score']) || 0) + gain.reduce((t, g) => t + g[1], 0));
        upd['Score Breakdown'] = (r['Score Breakdown'] ? r['Score Breakdown'] + ' · ' : '') + scoreText(gain);
      }
      note = '[site-check ' + today + '] ' + site.domain + ' names the company on its homepage' +
        (siteWords(r.Company).filter((w) => GENERIC_WORDS.indexOf(w) < 0).length < 2 ? ' (short name: check it is the same company)' : '') +
        '. ' + (emails.length ? 'Email published on the site' + (emails.length > 1 ? ' (also ' + emails.slice(1, 3).join(', ') + ')' : '') + '.' : 'No email published on the site.') +
        (people.length ? ' Named on the site: ' + people.map((x) => x.name + ' (' + x.title + ')').join(', ') + '.' : ' No owner or founder named on the site.');
    } else {
      note = '[site-check ' + today + '] No website found by name.';
    }
    upd.Notes = (r.Notes ? r.Notes + '\n' : '') + note;
    updateObject_(c.tab, r._row, upd);
  }
  return out;
}

// ── Prospect email: sent only when you press Send on a lead ────────────────

const DO_NOT_EMAIL = /^(Not Interested|Do Not Email|Bounced)$/;

function sendingState_(s) {
  const today = today_();
  const sentToday = rows_('Email Log').filter((r) => String(r.Time).slice(0, 10) === today).length;
  return { sentToday: sentToday, limit: Number(s.daily_send_limit) || 20, paused: String(s.sending_paused).toUpperCase() === 'TRUE' };
}

function sendEmail_(b) {
  const s = settings_();
  const st = sendingState_(s);
  if (st.paused) return { ok: false, error: 'Sending is paused.' };
  const to = String(b.to || '').trim().toLowerCase();
  if (!/^[^@\s,;]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(to)) return { ok: false, error: 'That email address does not look right.' };
  const subject = String(b.subject || '').trim();
  const text = String(b.body || '').trim();
  if (!subject || !text) return { ok: false, error: 'Write a subject and a message first.' };
  const found = findLead_(b.leadId);
  if (!found) return { ok: false, error: 'No lead ' + b.leadId };
  if (DO_NOT_EMAIL.test(found.row['Outreach Status'])) return { ok: false, error: 'This lead is marked ' + found.row['Outreach Status'] + '.' };
  if (rows_('Email Log').some((r) => String(r.To).toLowerCase() === to)) return { ok: false, error: to + ' has already been emailed.' };
  if (st.sentToday >= st.limit) return { ok: false, error: 'Today\'s limit of ' + st.limit + ' emails is reached.' };
  const full = text + (s.email_signature ? '\n\n' + s.email_signature : '') +
    '\n\nIf this isn\'t relevant, just reply "no" and I won\'t write again.';
  const msg = GmailApp.createDraft(to, subject, full, s.sender_name ? { name: s.sender_name } : {}).send();
  const threadId = msg.getThread().getId();
  const now = fmtDateTime_(new Date());
  appendObjects_('Email Log', EMAIL_LOG_HEADERS, [{
    'Time': now, 'Lead ID': b.leadId, 'Company': found.row.Company, 'To': to, 'Subject': subject,
    'Status': 'Sent', 'Thread ID': "'" + threadId, 'Replied At': '', 'Reply Snippet': '',
  }]);
  updateObject_(found.tab, found.row._row, {
    'Business Email': found.row['Business Email'] || to, 'Email Subject': subject, 'Email Body': text,
    'Sent At': now, 'Thread ID': "'" + threadId, 'Outreach Status': 'Sent', 'Last Updated': now,
  });
  return { ok: true, message: 'Sent to ' + to + ' (' + (st.sentToday + 1) + ' of ' + st.limit + ' today).' };
}

/** Replies and bounces on sent threads go to the lead and the Email Log. */
function checkReplies_() {
  const pending = rows_('Email Log').filter((r) => r['Thread ID'] && r.Status === 'Sent');
  if (!pending.length) return { ok: true, replies: 0 };
  const me = String(Session.getEffectiveUser().getEmail() || '').toLowerCase();
  let replies = 0;
  pending.slice(-300).forEach((r) => {
    let thread = null;
    try { thread = GmailApp.getThreadById(String(r['Thread ID'])); } catch (err) { return; }
    if (!thread) return;
    const reply = thread.getMessages().slice(1).filter((m) => !me || String(m.getFrom()).toLowerCase().indexOf(me) < 0)[0];
    if (!reply) return;
    replies++;
    const bounced = /mailer-daemon|postmaster/i.test(reply.getFrom());
    const snippet = String(reply.getPlainBody() || '').split(/\n>|\nOn .{5,120} wrote:/)[0].replace(/\s+/g, ' ').trim().slice(0, 300);
    const when = fmtDateTime_(reply.getDate());
    updateObject_('Email Log', r._row, { 'Status': bounced ? 'Bounced' : 'Replied', 'Replied At': when, 'Reply Snippet': snippet });
    const found = findLead_(r['Lead ID']);
    if (!found) return;
    const upd = { 'Replied At': when, 'Reply Snippet': snippet, 'Last Updated': fmtDateTime_(new Date()) };
    if (bounced) { upd['Outreach Status'] = 'Bounced'; upd['Email Status'] = 'bounced'; }
    else if (/^(Sent|Not Contacted|Draft Ready)$/.test(found.row['Outreach Status'])) upd['Outreach Status'] = 'Replied';
    updateObject_(found.tab, found.row._row, upd);
  });
  return { ok: true, replies: replies };
}

// ── API (web app) ─────────────────────────────────────────────────────────

const DASHBOARD_FIELDS = ['Qualification', 'Outreach Status', 'Notes', 'Company Size', 'Website', 'Decision Maker',
  'Title', 'Business Email', 'Phone', 'Email Subject', 'Email Body'];
const BRIDGE_FIELDS = ['Company', 'Website', 'Domain', 'Company Size', 'Decision Maker', 'Title',
  'Business Email', 'Email Status', 'Outreach Status', 'Sellbird ID', 'Lead Score', 'Qualification', 'Notes', 'Phone'];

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
  if (clean.Phone && /^[+=]/.test(clean.Phone)) clean.Phone = "'" + clean.Phone;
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
      emailLog: rows_('Email Log').slice(-1000),
      sending: sendingState_(s),
      summary: rows_('Daily Summary'),
      history: rows_('Discovery History').slice(-500),
      settings: rows_('Settings').map((r) => Object.assign(r, { Value: s[String(r.Key)] })),
      state: {
        today: today_(), approvedToday: s.approved_date === today_(),
        approvalRequired: String(s.approval_required).toUpperCase() === 'TRUE',
        paused: String(s.discovery_paused).toUpperCase() === 'TRUE',
        lastRun: s.last_run || '',
        contactSweep: s.contact_sweep || '',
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
    return manualRun_();
  }
  if (action === 'updateLead') return applyLeadUpdate_(body.leadId, body.fields, DASHBOARD_FIELDS);
  if (action === 'sendEmail') return withLock_(() => sendEmail_(body));
  if (action === 'checkReplies') {
    const out = withLock_(() => checkReplies_());
    return out.ok ? { ok: true, message: out.replies + ' new replies or bounces.' } : out;
  }
  if (action === 'pauseSending') { setSetting_('sending_paused', 'TRUE'); return { ok: true, message: 'Sending paused.' }; }
  if (action === 'resumeSending') { setSetting_('sending_paused', 'FALSE'); return { ok: true, message: 'Sending resumed.' }; }
  if (action === 'findContacts') return startContactSweep_();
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

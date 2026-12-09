# StowFlex Lead Engine

A zero-cost B2B lead discovery system for StowFlex (warehousing, 3PL, co-warehousing, fulfilment) built on free services only:

| Piece | Runs on | Cost | Always on? |
| --- | --- | --- | --- |
| Lead database | Google Sheets | Free | Yes |
| Backend, scheduler, discovery, approvals | Google Apps Script (bound to the Sheet) | Free | Yes, on Google's servers |
| Dashboard | GitHub Pages (static HTML) | Free | Yes |
| Enrichment, decision-makers, email checks, drafts, Outbox, sending | Sellbird on your PC + your Claude plan | Free | Only while your PC is on |

Nothing here needs a VPS, a paid database, paid API credits or a paid subscription.

---

## 1. Architecture

```
                 ┌──────────────────────── Google (free, always on) ────────────────────────┐
                 │                                                                           │
  Google News ──▶│  Apps Script  ── time triggers (Asia/Kolkata)                             │
  RSS (no key)   │   • 08:00  emails you: "Approve today's discovery?"                       │
                 │   • hourly 09:00–19:00: if approved today and not paused →                │
                 │       search news per segment × city, classify signal, score,             │
                 │       dedupe against every tab, append new leads with evidence URL        │
                 │   • Web app API (token-protected): read data, approve, pause, update      │
                 │                         │                                                 │
                 │                         ▼                                                 │
                 │                  Google Sheet (source of truth)                           │
                 │   Manufacturers · Distributors · E-commerce & D2C · Interested Leads      │
                 │   Daily Summary · Discovery History · Settings · _Articles (hidden)       │
                 └───────────────▲──────────────────────────────▲────────────────────────────┘
                                 │ HTTPS + token                │ HTTPS + token
                 ┌───────────────┴──────────┐      ┌────────────┴────────────────────────────┐
                 │ Dashboard (GitHub Pages) │      │ Your PC, when it is on                   │
                 │ static HTML/JS, no keys  │      │ bridge/stowflex_bridge.py + Sellbird     │
                 │ token typed in, kept in  │      │  pull: new leads → Sellbird companies    │
                 │ this browser only        │      │  Sellbird: website, people, email check, │
                 └──────────────────────────┘      │   drafts → Outbox (you approve sends)    │
                                                    │  push: contacts, email status, outreach  │
                                                    └──────────────────────────────────────────┘
```

Why this shape:

- **Apps Script is the free always-on server.** It runs on Google's machines with time triggers, so discovery and the morning approval email keep working with your laptop off.
- **Sellbird needs your PC.** It is Python, keeps a local SQLite cache, and drafts through the Claude Code CLI signed in to your plan. No free host runs it continuously, so that half runs when your PC is on and catches up the backlog each time.
- **No credentials in the dashboard.** The page holds no keys. You type an access token once; it stays in your browser's local storage. The Google Sheet stays private to your Google account.

## 2. Google Sheets database

Lead tabs (Manufacturers, Distributors, E-commerce & D2C) share these columns:

| Column | Filled by | Meaning |
| --- | --- | --- |
| Lead ID | Apps Script | `SF-YYYYMMDD-xxxxx`, stable |
| Company | Apps Script, corrected by Sellbird | Name taken from the news headline |
| Website, Domain | Sellbird bridge | The company's own site |
| Segment | Apps Script | Manufacturer, Distributor or E-commerce & D2C |
| Industry | Apps Script | FMCG, Electronics, Pharma, Apparel, Furniture, Food & Beverage, Consumer Goods, Wholesale |
| City | Apps Script | One of the 7 target cities, from the headline or query |
| Company Size | Manual / Sellbird | Blank unless known; never guessed |
| Buying Signal | Apps Script | The headline, verbatim |
| Signal Type | Apps Script | New Facility, Warehouse Expansion, Business Expansion, Distribution Expansion, Hiring, Funding & Growth |
| Evidence URL, Evidence Date, Source | Apps Script | The article link, its date and publisher |
| Warehousing Need | Apps Script | What the evidence implies, in one line |
| StowFlex Service | Apps Script | Best-fit service for that signal and segment |
| Decision Maker, Title, Business Email, Email Status | Sellbird bridge | From the company's own site; status is verified / risky / guess / invalid / not found |
| Lead Score | Apps Script, raised by Sellbird | 0–100, see below |
| Qualification | Apps Script / you | New, Needs Review, Qualified, Rejected, New Signal |
| Outreach Status | Sellbird bridge / you | Not Contacted, Draft in Outbox, Sent, Replied, Interested, Not Interested |
| First Discovered, Last Signal Date, Last Updated | Apps Script | Dates in Asia/Kolkata |
| Notes | Anyone | Free text; later signals are appended here |
| Sellbird ID | Sellbird bridge | Link to Sellbird's local record |

Other tabs:

- **Interested Leads**: Lead ID, Company, Segment, City, Contact, Email, Reply Summary, Reply Date, Next Step, Updated.
- **Daily Summary**: Date, Approved At, Searches, Articles Scanned, New Leads, Duplicates, Manufacturers, Distributors, E-commerce, Rejected, Errors.
- **Discovery History**: Run ID, Time, Trigger, Segment, City, Query, Articles, New, Duplicates, Status, Error.
- **Settings**: Key, Value, Description (timezone, cities, pause switch, today's approval, limits, notify email).
- **_Articles** (hidden): every article already read, so no article is processed twice.

**Lead score (0–100).** Signal strength (up to 35) + segment and industry match (15) + target city (15) + recency (up to 15) + clear company name (10) + website found (5) + verified decision-maker email (5). Large enterprises that run their own logistics lose 25 points. Below 40 is marked Needs Review.

**Duplicates.** A lead's key is its normalised company name (lower case, no Ltd/Pvt/Limited/India/Private/Group) and, once known, its domain. Before adding a lead, Apps Script checks the key against all three lead tabs. A known company is not added again. If the article is a different signal type, or 30+ days newer than its last signal, the existing row gets Qualification = New Signal, a new Last Signal Date, and the headline added to Notes. Sellbird adds its own domain dedup on top.

## 3. Dashboard

One static page, hosted on GitHub Pages, in a clean light theme that fits phones:

- **Overview**: totals, new today, qualified, interested, by segment, by city, last 14 days of discovery.
- **Manufacturers, Distributors, E-commerce & D2C, All Prospects**: searchable, filterable tables (city, signal type, qualification, outreach, minimum score) with the evidence link on every row, and a CSV export of what is filtered.
- **Lead panel**: the company's contact (person, email, phone, website, editable) and an **email box** with a draft built from the news, which you edit and send with **Send email**.
- **Emails**: every email sent, its status (Sent, Replied, Bounced), the reply's first lines, sent today against the daily limit, Check replies now, Pause sending.
- **Interested Leads**, **Discovery History**: tables with search and CSV export.
- **Settings**: the Settings tab, with the access token stored in this browser only.
- **Controls** (top bar): Approve today's discovery, Run a batch now, Find contacts, Pause / Resume discovery.
- Each lead row can be marked Qualified, Rejected or Interested; the change is written to the Sheet.

## 4. What works without payment

- Discovery of new companies from Google News RSS, which is free and needs no key, across the 3 segments and 8 cities (Kolkata added), every day, laptop off. Searches aim at MSMEs and small brands (seed and pre-seed rounds, SME IPOs, first units, small distributors), and with `target_size` = `small` a company the news shows is large (a well-known group, a multinational, a ₹100 crore+ deal, a listed company) is skipped. Company Size says why: "Small (seed in the news)".
- Contacts, laptop off: after each batch, the script guesses each company's domain from its name, accepts it only if the homepage shows the full name and India, and takes the email and phone the site itself publishes (including Cloudflare-hidden addresses and the contact page). Email Status says "on site", meaning published by the company, not verified. In a live test on 10 new leads: 6 websites, 5 emails on the company's own domain.
- Sending, laptop off: **Send email** on a lead sends it from your Gmail, once per address, within `daily_send_limit` (20), never to Not Interested, Do Not Email or Bounced leads, with a one-line opt-out added. Every hour the script reads the thread for a reply or bounce and records it on the lead and the Emails page.
- Signals with evidence: new facilities, warehouse expansion, business expansion, distribution expansion, funding and growth, and hiring news.
- Scoring, deduplication, re-surfacing on a new signal, discovery history, daily summary.
- Morning approval email, discovery only after approval, pause and resume, all in Asia/Kolkata.
- The dashboard, hosted free, with search, filters and CSV export.
- With your PC on: Sellbird finds each company's website and decision-makers from its own site. It checks email patterns free with SMTP where the mail server allows it. It drafts emails on your Claude plan, holds them in its Outbox, and sends only after your separate approval.

### Measured on 8 Dec 2026 (see `tests/`)

| Test | Result |
| --- | --- |
| Full day of discovery, 35 searches, live Google News (`tests/appscript.sim.test.js`) | 660 articles read, 32 new companies (15 manufacturers, 6 distributors, 11 e-commerce), 0 duplicates, 0 errors, every lead with an evidence URL |
| Same news read again | 0 new rows (no duplicates) |
| Approval gate | Nothing runs before approval; the reminder email stops once approved; pause blocks batches |
| Bridge on 12 leads (`tests/mock_sheet_api.py`, throwaway database) | 8 websites matched by name and confirmed on the homepage, 10 contacts found on the companies' own sites (e.g. founders, joint MDs) |
| Email status of those contacts | All "guess": free checks can't verify Google/Microsoft-hosted mailboxes, so Sellbird won't send to them |

Expect roughly 20–40 new companies on the first day, then fewer as the same news repeats. On quiet news days it may be close to zero, because only genuinely new articles create leads. Headline parsing is automatic, so some leads will be wrong (a person or a holding company instead of a buyer). Leads under the score threshold are marked Needs Review, and Rejected removes a lead from everything.

## 5. What does not work, or needs more

| Feature | Limit without payment | Option |
| --- | --- | --- |
| Sellbird running with your laptop off | Not possible free. Claude cloud sessions are temporary: each starts fresh and loses Sellbird's local database. | Leave Sellbird for when the PC is on. Discovery still runs in Apps Script. A free always-on host would need your own account and is not set up here. |
| Verified emails at Google Workspace / Microsoft 365 companies | Free SMTP checks can't verify these. Such addresses stay labelled "guess" or "risky", and Sellbird never sends to a guess. | Reoon's free tier (600 checks a month) needs a free sign-up, which you would do yourself. |
| Hiring signals from Naukri or LinkedIn | No free API. Only hiring news, and careers pages Sellbird reads on your PC. | None free. |
| Company size | No free source of headcount or revenue | Only what the news says (seed round, SME IPO, ₹ amount, multinational); otherwise blank |
| Decision-maker names | Company websites rarely name the owner where a script can read it | Add the name from LinkedIn or a call in the lead's Contact box; Sellbird can try on your PC |
| Verified emails | "on site" means the company publishes it, which is usually reliable, but nothing checks the mailbox | A bounce is caught and the lead is marked Bounced. Reoon's free tier would check first; it needs your own sign-up |
| Websites for news-found companies | Free keyless web search did not work from this PC in testing (DuckDuckGo and Google returned nothing, Bing returned unrelated links). The bridge therefore guesses domains from the name and accepts one only if its homepage shows the full company name and mentions India. In the test that matched 8 of 12. A one-word name gets a "please confirm" note. | TinyFish's free key (no card, a sign-up you would do) makes search work: put `TINYFISH_API_KEY` in Sellbird's `.env` |
| Google quotas | Apps Script free quota: 20,000 web fetches a day and 90 minutes of trigger time a day on a free Gmail account. Workspace accounts get more. | The defaults stay well inside these. |
| Sending from your main stownest.com mailbox | Works, but cold email from a main domain can hurt its reputation if many go unanswered | Keep the daily limit low (20) and write personally. A separate sending domain is the safer long-term setup |

## 6. Setup

You do these steps; each needs your own Google, GitHub or PC login.

### A. Google Sheet and Apps Script (about 10 minutes)

1. Create a new Google Sheet named **StowFlex Leads**. Keep it private.
2. In the Sheet: **Extensions → Apps Script**. Delete the sample code.
3. Paste the contents of `apps-script/Code.gs` into `Code.gs`.
4. Open **Project Settings** (gear icon), tick **Show "appsscript.json" manifest file**, then paste the contents of `apps-script/appsscript.json` into it.
5. Back in the editor, choose the function **setup** and press **Run**. Grant access when Google asks. This creates the tabs, the Settings rows and the triggers, and writes an **access token** to the execution log. Copy that token.
6. **Deploy → New deployment → Web app**. Set *Execute as*: **Me**, *Who has access*: **Anyone**. Copy the **Web app URL**.
   Anyone with the URL can reach the API, but every call is refused without the token.
7. Optional: run **testDiscovery** once. It runs one small batch without needing approval and writes what it found.

### B. Dashboard on GitHub Pages (about 5 minutes)

1. Create a new **public** GitHub repository, for example `stowflex-leads`. Your existing `LEADS` repo stays untouched.
2. Push this folder to it. It contains no secrets: `.env` is in `.gitignore`.
3. Repository **Settings → Pages → Build from branch → main → /docs**.
4. Open `https://<your-github-name>.github.io/stowflex-leads/`, paste the Web app URL and the token, and press **Connect**. Both stay in that browser only.

### C. Sellbird on your PC (when you want enrichment and drafts)

1. Install the Claude Code CLI and sign in. It isn't installed on this PC yet:
   `npm install -g @anthropic-ai/claude-code`, then `claude login`.
2. Copy `bridge/sellbird.local.yaml` into the Sellbird folder. Fill in the sender name, email and postal address marked `TODO`.
3. Copy `bridge/.env.example` to `bridge/.env` and fill in `STOWFLEX_API_URL` and `STOWFLEX_TOKEN` (from step A).
4. Each time you want to enrich (PowerShell, in the Sellbird folder):
   ```
   .venv\Scripts\python ..\stowflex-leads\bridge\stowflex_bridge.py sync
   ```
   `sync` pulls new leads into Sellbird, finds websites, reads team pages, checks emails and pushes everything back to the Sheet.
5. Drafting and sending stay inside Sellbird and need your mailbox. Connect it with `sellbird gmail`, then run `sellbird run`. Every email waits in the Outbox at `sellbird dashboard` until you approve it.

### Tests

```
node tests/discovery.test.js --live      # parsing and scoring against live Google News
node tests/appscript.sim.test.js         # the whole Apps Script backend with simulated Google services
node tests/enrich.live.test.js           # the contact finder on real company sites (after --live)
```

The bridge test needs a stand-in Sheet and a throwaway Sellbird home; see the top of `tests/mock_sheet_api.py`.

### After changing Code.gs

Paste it into the Apps Script editor and save, choose **setup** in the Run list and run it once (it adds new columns, tabs and settings, and asks for Gmail permission), then **Deploy → Manage deployments → Edit → Version: New version → Deploy**. The web app URL stays the same.

### Daily routine

- 08:00 IST: an email to the Sheet owner's inbox (or `notify_email`) asks you to approve. Open the dashboard and press **Approve today**.
- 09:00–19:00 IST: discovery runs one batch an hour until all segment × city searches are done, then keeps finding contacts. You don't press Run a batch now; it's only for seeing results at once.
- Evening: open leads, check the evidence, edit the draft and press **Send email** on the good ones. Replies show on the Emails page within the hour; answer them in Gmail.
- When your PC is on: run the bridge `sync`, review drafts in Sellbird's Outbox, approve what should go.

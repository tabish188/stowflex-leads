"""StowFlex bridge: Google Sheet <-> Sellbird, run on your PC when it is on.

Run it with Sellbird's own Python, from the Sellbird folder:

    .venv\\Scripts\\python ..\\stowflex-leads\\bridge\\stowflex_bridge.py sync

Commands
    pull     New leads from the Sheet -> find each company's website -> Sellbird company
    enrich   Read each StowFlex company's own site for decision-makers and emails
             (Sellbird's own people finder and email checks)
    push     Contacts, email status and outreach status -> back to the Sheet
    sync     pull, enrich, push
    check    Test the connection to the Sheet and print counts

It never sends email and never approves anything: drafts and sends stay in
Sellbird's Outbox, behind your approval. It uses only free sources: web search
without a key (DuckDuckGo, Bing, Google HTML), the companies' own sites, DNS
and SMTP checks, plus any keys you already put in Sellbird's .env.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sys
from datetime import date, datetime, timedelta
from pathlib import Path

import httpx

HERE = Path(__file__).resolve().parent
STATE_FILE = HERE / ".bridge-state.json"
RETRY_WEBSITE_AFTER_DAYS = 7
DEFAULT_LIMIT = 15

# Every StowFlex target is in India: a site that never mentions India is someone else.
INDIA_WORDS = ("india", "bengaluru", "bangalore", "chennai", "hyderabad", "coimbatore", "mumbai",
               "pune", "delhi", "gurugram", "gurgaon", "noida", "+91", "₹", "gstin", "cin:")

# Sites that write ABOUT companies: never a company's own website.
MEDIA_RE = re.compile(
    r"(^|\.)(news|times|hindu|thehindu|economictimes|indiatimes|livemint|business-standard|moneycontrol|"
    r"financialexpress|thehindubusinessline|inc42|yourstory|entrackr|vccircle|indianretailer|"
    r"zaubacorp|tofler|thecompanycheck|instafinancials|ambitionbox|glassdoor|naukri|indeed|linkedin|"
    r"crunchbase|tracxn|zoominfo|dnb|rocketreach|apollo|owler|wikipedia|facebook|instagram|twitter|"
    r"x|youtube|amazon|flipkart|indiamart|justdial|tradeindia|exportersindia|medium|reddit|quora|"
    r"bloomberg|reuters|cnbctv18|ndtv|outlookbusiness|businesstoday|forbesindia|fortuneindia|"
    r"theprint|scroll|newindianexpress|deccanherald|deccanchronicle|telanganatoday|dtnext|"
    r"thestatesman|freepressjournal|punemirror|mid-day|apparelresources|fibre2fashion|"
    r"pharmabiz|expresspharma|etretail|etauto|electronicsforyou|eletimes|oemupdate|"
    r"prnewswire|businesswire|globenewswire|newswire|einpresswire|pressreader|google|bing|yahoo|"
    r"duckduckgo|msn)\.",
    re.I,
)


# ── Sheet API ────────────────────────────────────────────────────────────

def load_bridge_env() -> tuple[str, str]:
    env_file = HERE / ".env"
    values = {}
    if env_file.exists():
        for line in env_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                values[k.strip()] = v.strip().strip('"').strip("'")
    url = os.environ.get("STOWFLEX_API_URL") or values.get("STOWFLEX_API_URL", "")
    token = os.environ.get("STOWFLEX_TOKEN") or values.get("STOWFLEX_TOKEN", "")
    if not url or not token:
        sys.exit("Set STOWFLEX_API_URL and STOWFLEX_TOKEN in bridge/.env (see .env.example).")
    local_test = os.environ.get("STOWFLEX_TEST") == "1" and url.startswith("http://127.0.0.1:")
    if not url.startswith("https://script.google.com/") and not local_test:
        sys.exit("STOWFLEX_API_URL must be your Apps Script web app URL (https://script.google.com/...).")
    return url, token


class SheetApi:
    def __init__(self, url: str, token: str):
        self.url, self.token = url, token

    def call(self, action: str, **extra) -> dict:
        body = json.dumps({"token": self.token, "action": action, **extra})
        r = httpx.post(self.url, content=body, headers={"Content-Type": "text/plain;charset=utf-8"},
                       follow_redirects=True, timeout=120)
        r.raise_for_status()
        out = r.json()
        if not out.get("ok"):
            raise RuntimeError(f"Sheet refused {action}: {out.get('error')}")
        return out


# ── Local bookkeeping ────────────────────────────────────────────────────

def read_state() -> dict:
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"website_attempts": {}}


def write_state(state: dict) -> None:
    STATE_FILE.write_text(json.dumps(state, indent=1), encoding="utf-8")


# ── Sellbird access ──────────────────────────────────────────────────────

async def sellbird():
    """(state manager, scout, config). Scout is used only for its web search,
    site fetching and people finder; its Claude scoring is never called here."""
    from sellbird.agents.scout import Scout
    from sellbird.config import load_config, load_env
    from sellbird.state import StateManager

    config = load_config()
    env = load_env()
    state = StateManager()
    await state.init_db()
    scout = Scout(brain=None, state=state, config=config, env=env)
    return state, scout, config


async def query(state, sql: str, params: tuple = ()) -> list[dict]:
    import aiosqlite
    async with state._connect() as db:
        db.row_factory = aiosqlite.Row
        async with db.execute(sql, params) as cur:
            return [dict(r) for r in await cur.fetchall()]


# ── Website resolution ───────────────────────────────────────────────────

def name_tokens(name: str) -> list[str]:
    words = re.sub(r"[^a-z0-9 ]+", " ", name.lower()).split()
    stop = {"pvt", "private", "ltd", "limited", "india", "the", "co", "company", "group", "and", "of",
            "industries", "llp", "inc", "brand", "foods", "pharma", "labs"}
    return [w for w in words if w not in stop and len(w) > 1] or words


def name_on_page(name: str, text: str) -> bool:
    """The company's name, in order, on the page ("Parag Milk Foods"; "India" optional).
    A token alone is not enough: parag.com could be anyone."""
    words = [w for w in re.sub(r"[^a-z0-9 ]+", " ", name.lower()).split()
             if w not in {"pvt", "private", "ltd", "limited", "llp", "inc", "the"}]
    for ws in (words, [w for w in words if w != "india"]):
        if ws and re.search(r"\b" + r"[\W_]*".join(map(re.escape, ws)) + r"\b", text):
            return True
    return False


def domain_guesses(name: str) -> list[str]:
    """Likely domains from a name, most likely first: full name, core words,
    with and without "india", on .com, .in and .co.in."""
    words = re.sub(r"[^a-z0-9 ]+", " ", name.lower()).split()
    legal = {"pvt", "private", "ltd", "limited", "llp", "inc", "the", "co", "company"}
    full = [w for w in words if w not in legal]
    core = name_tokens(name)
    stems = []
    for ws in (full, [w for w in full if w != "india"], core, full[:2], core[:1]):
        stem = "".join(ws)
        if len(stem) >= 4 and stem not in stems:
            stems.append(stem)
    out = []
    for stem in stems:
        for tld in (".com", ".in", ".co.in"):
            out.append(stem + tld)
    out += [s + "india.com" for s in stems[:1]]
    return out


async def resolve_website(scout, name: str, city: str) -> tuple[str, str]:
    """(domain, why) for a company's own site, or ("", why not). Free sources only."""
    from sellbird.collectors.discover import is_junk, name_matches_domain, normalize_domain

    tokens = name_tokens(name)
    if not tokens:
        return "", "no usable name"
    candidates: list[str] = []
    for q in (f'"{name}" official website', f"{name} {city} India"):
        scout._queries_this_cycle = 0          # one budget per company, not per run
        for url, _snippet in await scout._web_search(q):
            d = normalize_domain(url)
            if not d or d in candidates or is_junk(d) or MEDIA_RE.search(d):
                continue
            if name_matches_domain(name, d) or any(t in d.replace("-", "") for t in tokens if len(t) > 3):
                candidates.append(d)
        if candidates:
            break
    for guess in domain_guesses(name):
        if guess not in candidates:
            candidates.append(guess)

    for d in candidates[:12]:
        resp = await scout._fetch(f"https://{d}", timeout=8, retries=1)
        if resp is None:
            continue
        text = (resp.text or "")[:200_000].lower()
        final = normalize_domain(str(resp.url)) or d
        if MEDIA_RE.search(final) or is_junk(final):
            continue
        indian = final.endswith(('.in', '.co.in')) or any(w in text for w in INDIA_WORDS)
        if name_on_page(name, text) and indian:
            return final, "homepage names the company and India"
    return "", "no site found that names the company"


# ── Commands ─────────────────────────────────────────────────────────────

async def cmd_pull(api: SheetApi, limit: int) -> None:
    from sellbird.models import Company

    state, scout, _config = await sellbird()
    book = read_state()
    attempts = book.setdefault("website_attempts", {})
    leads = api.call("pending")["leads"]
    today = date.today()
    updates, done = [], 0
    for lead in leads:
        if done >= limit:
            break
        lid = lead["Lead ID"]
        if lead.get("Sellbird ID") and lead.get("Website"):
            continue
        last = attempts.get(lid)
        if last and not lead.get("Website") and today - date.fromisoformat(last) < timedelta(days=RETRY_WEBSITE_AFTER_DAYS):
            continue
        done += 1
        domain = (lead.get("Domain") or "").strip()
        why = "from the sheet"
        if not domain:
            domain, why = await resolve_website(scout, lead["Company"], lead.get("City", ""))
            attempts[lid] = today.isoformat()
        if not domain:
            print(f"  ? {lead['Company']}: {why}")
            continue
        company = Company(
            name=lead["Company"], domain=domain, website=f"https://{domain}",
            industry=lead.get("Industry", ""), location=f"{lead.get('City', '')}, India",
            source="stowflex", source_url=lead.get("Evidence URL", ""),
            external_id=f"stowflex:{lid}", notes=lead.get("Buying Signal", ""),
        )
        company_id = await state.add_company(company)
        fields = {"Website": f"https://{domain}", "Domain": domain, "Sellbird ID": company_id}
        if len(name_tokens(lead["Company"])) == 1 and why != "from the sheet":
            note = f"{today.isoformat()}: website matched by a one-word name; please confirm {domain}."
            fields["Notes"] = (lead.get("Notes") + chr(10) if lead.get("Notes") else "") + note
        if not lead.get("Website"):
            fields["Lead Score"] = min(100, int(float(lead.get("Lead Score") or 0)) + 5)
        updates.append({"leadId": lid, "fields": fields})
        print(f"  + {lead['Company']}: {domain} ({why})")
    write_state(book)
    if updates:
        out = api.call("bridgeUpdate", updates=updates)
        print(f"pull: {out['updated']} leads linked to Sellbird, {len(out.get('failed') or [])} failed.")
    else:
        print("pull: nothing new to link.")


async def cmd_enrich(limit: int) -> None:
    state, scout, _config = await sellbird()
    rows = await query(state, """
        SELECT c.id, c.name, c.domain, c.industry FROM companies c
        WHERE c.source = 'stowflex' AND c.domain != ''
          AND NOT EXISTS (SELECT 1 FROM prospects p WHERE p.company_id = c.id)
          AND (c.prospects_checked_at IS NULL OR c.prospects_checked_at < datetime('now', '-14 days'))
        ORDER BY c.prospects_checked_at IS NOT NULL, c.created_at LIMIT ?""", (limit,))
    found = 0
    for c in rows:
        try:
            contacts = await scout._contacts_from_company(
                company_id=c["id"], domain=c["domain"], company_name=c["name"],
                industry=c["industry"] or "", source="stowflex_bridge")
        except Exception as e:                     # one bad site must not stop the run
            print(f"  ! {c['name']}: {e}")
            contacts = []
        for p in contacts:
            await state.add_prospect(p)
            found += 1
            print(f"  + {c['name']}: {p.first_name} {p.last_name} ({p.title}) {p.email or 'no email'} [{p.email_status or 'unchecked'}]")
        await state.mark_prospects_checked(c["id"])
        if not contacts:
            print(f"  - {c['name']}: no named decision-maker on the site")
    print(f"enrich: {len(rows)} companies read, {found} contacts found.")


OUTREACH_RANK = {"Not Contacted": 0, "Draft in Outbox": 1, "Sent": 2, "Replied": 3, "Interested": 4, "Not Interested": 4}
EMAIL_RANK = {"verified": 0, "risky": 1, "guess": 2, "": 3, "invalid": 4}


async def cmd_push(api: SheetApi) -> None:
    from sellbird.register import company_status

    state, _scout, config = await sellbird()
    sheet = {l["Lead ID"]: l for l in api.call("allLeads")["leads"]}
    companies = await query(state, "SELECT * FROM companies WHERE source = 'stowflex' AND external_id LIKE 'stowflex:%'")
    updates = []
    for c in companies:
        lid = c["external_id"].split(":", 1)[1]
        lead = sheet.get(lid)
        if not lead:
            continue
        ps = await query(state, "SELECT * FROM prospects WHERE company_id = ?", (c["id"],))
        ob = await query(state, "SELECT o.status, o.send_at FROM outbox o JOIN prospects p ON p.id = o.prospect_id WHERE p.company_id = ?", (c["id"],))
        conv = await query(state, "SELECT c2.intent FROM conversations c2 JOIN prospects p ON p.id = c2.prospect_id WHERE p.company_id = ?", (c["id"],))
        fields: dict = {}
        live = [p for p in ps if p.get("status") != "lost"]
        if live:
            best = sorted(live, key=lambda p: (EMAIL_RANK.get(p.get("email_status") or "", 3), -(p.get("score") or 0)))[0]
            name = f"{best.get('first_name') or ''} {best.get('last_name') or ''}".strip()
            status = best.get("email_status") or ("not found" if not best.get("email") else "guess")
            fields.update({"Decision Maker": name, "Title": best.get("title") or "",
                           "Business Email": best.get("email") or "", "Email Status": status})
            if status == "verified" and lead.get("Email Status") != "verified":
                fields["Lead Score"] = min(100, int(float(lead.get("Lead Score") or 0)) + 5)
        elif c.get("prospects_checked_at") and not lead.get("Decision Maker"):
            fields["Email Status"] = "not found"

        reg, _why = company_status(c, ps, ob, [], [], bool(config.channels.email.send_to_risky))
        outreach = {"Draft waiting": "Draft in Outbox", "Approved": "Draft in Outbox", "Queued": "Draft in Outbox",
                    "Emailed": "Sent", "Replied": "Replied", "Opted out": "Not Interested"}.get(reg, "Not Contacted")
        intents = {(x.get("intent") or "").lower() for x in conv}
        if "interested" in intents:
            outreach = "Interested"
        elif intents & {"not_interested", "unsubscribe"}:
            outreach = "Not Interested"
        current = lead.get("Outreach Status") or "Not Contacted"
        # Never move a lead backwards, and never undo a status you set by hand.
        if OUTREACH_RANK.get(outreach, 0) > OUTREACH_RANK.get(current, 0) and current not in ("Interested", "Not Interested"):
            fields["Outreach Status"] = outreach
        changed = {k: v for k, v in fields.items() if str(lead.get(k, "")) != str(v)}
        if changed:
            updates.append({"leadId": lid, "fields": changed})
    for i in range(0, len(updates), 50):
        out = api.call("bridgeUpdate", updates=updates[i:i + 50])
        print(f"push: {out['updated']} rows updated.")
    if not updates:
        print("push: the sheet is already up to date.")


def cmd_check(api: SheetApi) -> None:
    data = api.call("data")
    counts = {t: len(rows) for t, rows in data["leads"].items()}
    print("Connected. Leads per tab:", counts)
    print("Today:", data["state"])


def main() -> None:
    parser = argparse.ArgumentParser(description="StowFlex Sheet <-> Sellbird bridge")
    parser.add_argument("command", choices=["pull", "enrich", "push", "sync", "check"])
    parser.add_argument("--limit", type=int, default=DEFAULT_LIMIT, help="Companies per step (default 15)")
    args = parser.parse_args()
    api = SheetApi(*load_bridge_env())
    if args.command == "check":
        cmd_check(api)
        return
    if args.command in ("pull", "sync"):
        asyncio.run(cmd_pull(api, args.limit))
    if args.command in ("enrich", "sync"):
        asyncio.run(cmd_enrich(args.limit))
    if args.command in ("push", "sync"):
        asyncio.run(cmd_push(api))


if __name__ == "__main__":
    main()

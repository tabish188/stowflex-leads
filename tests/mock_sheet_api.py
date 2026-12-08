"""A stand-in for the Apps Script API, for testing the bridge offline.
Serves the first N leads of docs/demo-data.json and applies bridge updates in memory.
    python tests/mock_sheet_api.py 8766 5
"""
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

PORT, N = int(sys.argv[1]), int(sys.argv[2])
data = json.loads((Path(__file__).parent.parent / "docs" / "demo-data.json").read_text(encoding="utf-8"))
leads = [r for t in data["leads"].values() for r in t]
leads.sort(key=lambda r: -r["Lead Score"])
leads = leads[:N]
ALLOWED = {"Company", "Website", "Domain", "Company Size", "Decision Maker", "Title", "Business Email",
           "Email Status", "Outreach Status", "Sellbird ID", "Lead Score", "Qualification", "Notes"}

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if body.get("token") != "test-token":
            out = {"ok": False, "error": "Unauthorized"}
        elif body["action"] == "pending":
            out = {"ok": True, "leads": [r for r in leads if not r["Sellbird ID"] or not r["Website"]]}
        elif body["action"] in ("allLeads",):
            out = {"ok": True, "leads": leads}
        elif body["action"] == "data":
            out = {"ok": True, "leads": {"All": leads}, "state": data["state"]}
        elif body["action"] == "bridgeUpdate":
            n = 0
            for u in body["updates"]:
                for r in leads:
                    if r["Lead ID"] == u["leadId"]:
                        r.update({k: v for k, v in u["fields"].items() if k in ALLOWED}); n += 1
            out = {"ok": True, "updated": n, "failed": []}
            Path(__file__).with_name("mock-sheet-after.json").write_text(json.dumps(leads, indent=1), encoding="utf-8")
        else:
            out = {"ok": False, "error": "Unknown action"}
        raw = json.dumps(out).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw))); self.end_headers(); self.wfile.write(raw)

HTTPServer(("127.0.0.1", PORT), H).serve_forever()

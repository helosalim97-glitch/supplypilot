"""Walks through the SupplyPilot demo against a running API, using only the HTTP API.

Run `pnpm --filter @supplypilot/api demo:seed` first and pass two of the tokens it prints:

    DEMO_MANAGER_TOKEN=sp_demo_... DEMO_BUYER_TOKEN=sp_demo_... python3 scripts/demo.py

Optional: SUPPLYPILOT_API_URL (default http://localhost:3001). The API needs WORKER_URL and
WORKER_SERVICE_TOKEN for steps 4-6. Standard library only. Each run changes the demo data
(it approves and receives an order and records decisions), so reseed a fresh database to
start over; steps that have nothing left to do say so and move on.
"""

import json
import os
import sys
import urllib.error
import urllib.request
import uuid

API = os.environ.get("SUPPLYPILOT_API_URL", "http://localhost:3001").rstrip("/")


class ApiError(Exception):
    def __init__(self, status: int, body: dict):
        error = body.get("error", {}) if isinstance(body, dict) else {}
        super().__init__(f"HTTP {status}: {error.get('code', '?')} {error.get('message', '')}".strip())
        self.status = status
        self.code = error.get("code")


def call(token: str, method: str, path: str, body: dict | None = None,
         headers: dict | None = None) -> tuple[int, dict, dict]:
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(f"{API}/v1{path}", data=data, method=method)
    request.add_header("Authorization", f"Bearer {token}")
    if data is not None:
        request.add_header("Content-Type", "application/json")
    for name, value in (headers or {}).items():
        request.add_header(name, value)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.status, dict(response.headers), json.loads(response.read() or b"{}")
    except urllib.error.HTTPError as error:
        raw = error.read()
        raise ApiError(error.code, json.loads(raw) if raw else {}) from None


def step(number: int, title: str) -> None:
    print(f"\n{number}. {title}")


def main() -> int:
    manager = os.environ.get("DEMO_MANAGER_TOKEN")
    buyer = os.environ.get("DEMO_BUYER_TOKEN")
    if not manager or not buyer:
        print("Set DEMO_MANAGER_TOKEN and DEMO_BUYER_TOKEN (printed by the demo seed).", file=sys.stderr)
        return 2

    step(1, "Find the demo organization")
    _, _, me = call(manager, "GET", "/me/organizations")
    org = next((o for o in me["data"] if o["slug"] == "harbor-pine-demo"), None)
    if org is None:
        print("   The manager token has no access to harbor-pine-demo; run the demo seed.", file=sys.stderr)
        return 1
    base = f"/organizations/{org['organizationId']}"
    print(f"   {org['name']} — signed in as {org['role']}")

    step(2, "Stock on hand")
    _, _, stock = call(manager, "GET", f"{base}/inventory?limit=50")
    for row in stock["data"]:
        print(f"   {row['skuCode']:<11} {row['warehouseCode']:<6} {row['onHand']:>5}")

    step(3, "Approve the waiting purchase order, then receive part of it")
    _, _, waiting = call(manager, "GET", f"{base}/purchase-orders?status=submitted")
    if waiting["data"]:
        order = waiting["data"][0]
        call(manager, "POST", f"{base}/purchase-orders/{order['id']}/approve", {})
        _, _, detail = call(buyer, "GET", f"{base}/purchase-orders/{order['id']}")
        first = detail["data"]["lines"][0]
        partial = {"lines": [{"lineId": first["id"], "quantity": first["quantityOrdered"] // 2}],
                   "reference": "DN-DEMO-1"}
        key = f"demo-{uuid.uuid4().hex[:16]}"
        status, _, _ = call(buyer, "POST", f"{base}/purchase-orders/{order['id']}/receipts", partial,
                                  {"Idempotency-Key": key})
        replay_status, replay_headers, _ = call(buyer, "POST", f"{base}/purchase-orders/{order['id']}/receipts",
                                                partial, {"Idempotency-Key": key})
        _, _, after = call(buyer, "GET", f"{base}/purchase-orders/{order['id']}")
        print(f"   {order['number']} approved by the manager; buyer received "
              f"{first['quantityOrdered'] // 2} × {first['skuCode']} ({status})")
        print(f"   Same delivery sent again: {replay_status}, Idempotent-Replayed="
              f"{replay_headers.get('Idempotent-Replayed', replay_headers.get('idempotent-replayed'))}; "
              f"order is now {after['data']['status']} with {after['data']['totalUnitsReceived']} units received")
        _, _, events = call(manager, "GET", f"{base}/purchase-orders/{order['id']}/events")
        print("   Audit trail: " + " → ".join(e["action"].split(".")[1] for e in events["data"]))
    else:
        print("   No order is waiting for approval (already done in an earlier run).")

    step(4, "Run the reorder check (the worker does the maths)")
    try:
        _, _, run = call(manager, "POST", f"{base}/reorders/runs", {})
    except ApiError as error:
        if error.code == "worker_unavailable":
            print("   The worker isn't reachable: start it and set WORKER_URL/WORKER_SERVICE_TOKEN for the API.")
            return 1
        raise
    result = run["data"]
    print(f"   created {result['created']}, unchanged {result['unchanged']}, superseded {result['superseded']}, "
          f"skipped {len(result['skipped'])}")
    _, _, pending = call(manager, "GET", f"{base}/reorders?status=pending")
    for p in pending["data"]:
        lead = p["evidence"]["leadTime"]
        print(f"   {p['skuCode']:<11} {p['warehouseCode']:<6} on hand {p['onHand']:>4}, reorder point "
              f"{p['reorderPoint']:>4}, safety stock {p['safetyStock']:>3} → order {p['suggestedQty']} "
              f"(lead time {lead['meanDays']} d, {lead['reliability']})")
    if not pending["data"]:
        print("   No pending proposals.")
        return 0

    proposal = pending["data"][0]
    step(5, f"Explain the {proposal['skuCode']} proposal (draft text that cites the numbers)")
    _, _, explanation = call(manager, "POST", f"{base}/reorders/{proposal['id']}/explanations")
    for point in explanation["data"]["points"]:
        print(f"   - {point['text']}  [{', '.join(point['evidence'])}]")
    call(manager, "POST", f"{base}/reorders/{proposal['id']}/explanations/{explanation['data']['id']}/review",
         {"decision": "accept"})
    print("   Explanation accepted by the manager (it never changes the proposal).")

    step(6, "Simulate a demand spike")
    name = f"Demo spike {uuid.uuid4().hex[:6]}"
    _, _, scenario = call(manager, "POST", f"{base}/scenarios",
                          {"name": name, "adjustments": {"demandMultiplier": 1.8}})
    _, _, sim = call(manager, "POST", f"{base}/scenarios/{scenario['data']['id']}/runs", {"version": 1})
    summary = sim["data"]["summary"]
    print(f"   '{name}' ×1.8: reorders {summary['baselineReorders']} → {summary['scenarioReorders']}, "
          f"order units {summary['baselineOrderUnits']} → {summary['scenarioOrderUnits']}")

    step(7, f"Approve the {proposal['skuCode']} proposal into a draft purchase order")
    _, _, decision = call(manager, "POST", f"{base}/reorders/{proposal['id']}/decision", {"decision": "approve"})
    po = decision["data"]["purchaseOrder"]
    print(f"   {po['number']} created as {po['status']} for {po['totalUnits']} units; a buyer submits it next.")
    print("\nDone. Open the web app to see the same data.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except ApiError as error:
        print(f"Request failed: {error}", file=sys.stderr)
        sys.exit(1)
    except urllib.error.URLError as error:
        print(f"Can't reach the API at {API}: {error.reason}", file=sys.stderr)
        sys.exit(1)

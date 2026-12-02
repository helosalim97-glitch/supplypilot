# SupplyPilot web

Next.js (App Router) front end. Pages render on the server and call the API
(`apps/api`) with the signed-in user's bearer token; the token sits in an
httpOnly cookie and is never handed to browser JavaScript.

## Screens

| Path | What it does |
|---|---|
| `/sign-in` | Paste an API token; it is checked with `GET /v1/me/organizations` before it is stored |
| `/orgs` | Organizations you belong to, with your role |
| `/orgs/:orgId/purchase-orders` | Purchase orders, newest first, filtered by status, 25 per page |
| `/orgs/:orgId/purchase-orders/:id` | Lines, status actions, receiving, deliveries and the audit trail |
| `/orgs/:orgId/reorders` | Reorder proposals (pending by default, `?status=approved\|rejected\|superseded\|all`), 25 per page; managers run a reorder check here |
| `/orgs/:orgId/reorders/:id` | The evidence behind one proposal and, for managers, approve/reject |
| `/orgs/:orgId/scenarios` | Demand scenarios, most recently changed first |
| `/orgs/:orgId/scenarios/:id` | Versions with their changes in plain words, stored results; managers run a version |
| `/orgs/:orgId/scenarios/:id/runs/:runId` | Baseline vs scenario totals and the per-SKU/warehouse comparison (`?change=` filter) |

On the order page the buttons follow the same role/status rules as the API
(`src/lib/purchase-orders.ts` mirrors `purchasing.state-machine.ts`): buyers
submit, cancel drafts and reopen rejected orders; managers approve, reject and
cancel approved orders. Reject and cancel need a reason. The API still checks
everything — for example an order cannot be approved by the person who
submitted it — and its error message is shown next to the button.

**Receiving** is shown to buyers and above on approved or partially received
orders. Enter the units that arrived per line (blank = nothing for that line)
plus an optional delivery note. Each form render carries its own
`Idempotency-Key`, so a double submit books the delivery once.

**Reorders.** "Run reorder check" (managers) asks the API, and through it the
forecasting worker, for fresh proposals and shows how many were new, unchanged,
superseded or skipped, with the reason for each skipped pair. A proposal page
shows the demand window, mean and spread of daily demand, the supplier's
measured lead time (samples, median/p90, on-time rate, reliability), the
worker's warnings, and each step of the calculation — safety stock, reorder
point, order-up-to level, inventory position, suggested quantity — as a
formula with the proposal's own numbers filled in. Approving (optionally with
another quantity and an expected date) raises a **draft** purchase order and
opens it; rejecting needs a reason. If the worker is down, the page says so and
nothing changes.

**Scenarios.** Running a version stores (or reuses, when nothing changed) a
snapshot and opens its results: reorders, units to order and stock-out risks
for the baseline and the scenario side by side, then every pair with its
outcome. Pairs whose outcome changed come first, then stock-out risks, then the
biggest quantity differences. Running a scenario never creates proposals or
orders.

Organizations you are not a member of, and unknown orders, show a 404 page.
An expired or revoked token sends you back to sign-in.

## Run locally

```bash
pnpm install
pnpm --filter @supplypilot/api dev          # API on :3001
SUPPLYPILOT_API_URL=http://localhost:3001 pnpm --filter @supplypilot/web dev   # web on :3000
```

| Variable | Default | |
|---|---|---|
| `SUPPLYPILOT_API_URL` | `http://localhost:3001` | Base URL of the API, used from the server only |

## Checks

```bash
pnpm --filter @supplypilot/web typecheck
pnpm --filter @supplypilot/web test    # Vitest: role/status rules, receiving form, list params, evidence, decisions, scenario results
pnpm --filter @supplypilot/web build
```

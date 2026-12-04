# Progress notes — weeks 2 to 6

What each roadmap week delivered, how it was checked, and what is still open.
Week 1 has its own note ([week-01.md](week-01.md)). The details of every
endpoint live in the [API README](../../apps/api/README.md).

## Week 2 — Tenancy and catalog

- NestJS API with `GET /v1/health` and a plain-SQL migration runner
  (`schema_migrations`, one transaction per file).
- Organizations, users, memberships with roles owner > manager > buyer >
  viewer, hashed bearer tokens. Unknown and other tenants' organizations get
  the same 403.
- SKUs, warehouses and suppliers with per-organization codes and composite
  foreign keys, so a row can never point into another organization.
- One error envelope for every failure, with field-level validation errors.

## Week 3 — Stock ledger and CSV import

- `inventory_events` is append-only (trigger on UPDATE/DELETE/TRUNCATE);
  corrections are new events. Movements need an `Idempotency-Key`; a replay
  returns the first event, a reused key with another body is a 409.
- `stock_balances` is kept by a trigger; `CHECK (on_hand >= 0)` is the
  negative-stock rule, reported as `409 insufficient_stock`.
- CSV upload with column mapping, preview and per-row errors; applying runs in
  a PostgreSQL-polled job (`SKIP LOCKED`) and skips rows already booked.

## Week 4 — Purchasing and receiving

- Purchase orders with lines, numbered per organization (`PO-000001`).
- draft → submitted → approved/rejected → partially received → received,
  enforced by the service and again by a database trigger. Nobody approves
  an order they submitted.
- Receipts, including partial deliveries, add ledger events in the same
  transaction; over-receipt is refused; every step is in `audit_events`.
- First web screens: token sign-in (httpOnly cookie), order list and page,
  status actions by role, receiving form.
- Fixed on the way: the balance trigger let issues fail on existing stock
  (migration 0010).

## Week 5 — Reorders and scenarios

- Python worker (FastAPI): supplier lead-time statistics (mean, spread,
  p50/p90, on-time rate, reliability), reorder point / safety stock /
  order-up-to calculator, reorder candidates and scenario simulations, all
  read-only and bearer-protected.
- API reorder runs store proposals (one pending per SKU and warehouse,
  unchanged ones kept, changed ones superseded); approving raises a draft
  order in the same transaction.
- Demand scenarios with append-only versions and stored, digest-deduplicated
  runs.
- Web pages for proposals (each formula with its numbers) and scenario results.

## Week 6 — AI explanations and release

- Reorder explanations (migration 0014): facts with stable ids are built from
  the stored proposal by plain code; the model only phrases them. Replies must
  be strict JSON, cite only known facts, and every number must equal a cited
  value; otherwise they are stored as `failed` with issue codes only. A
  deterministic mock is the default model, so nothing needs an API key.
  Per-organization daily token budget; drafts are accepted or dismissed by a
  manager and never change the proposal.
- Abuse tests: broken or fenced JSON, smuggled fields, instructions hidden in
  SKU or supplier names, invented evidence ids, another organization's figures.
- CI (GitHub Actions): ESLint + Ruff, API typecheck/unit tests/build and a
  static migration check, web typecheck/tests/build, worker and fixture tests,
  and a PostgreSQL 16 job that applies every migration to an empty database
  twice, runs the database suites and seeds the demo.
- Demo seed (`pnpm demo:seed`), [setup guide](../setup.md),
  [demo script](../demo.md) and `scripts/demo.py`.

## How it was checked

Each week was run against a real PostgreSQL (embedded PostgreSQL 17 on the
development machine): migrations from an empty database, the API database
suites, the worker's database tests and live HTTP checks with the API and
worker running. The web flows were checked in Chromium with Playwright scripts
against that live stack. The GitHub Actions workflow was added in week 6 and
has not been observed running yet.

## Known limitations

- No lockfile is committed; CI resolves dependencies on every run.
- Compose was written but not run on a machine with Docker; Redis/BullMQ are
  not used yet (the import job polls PostgreSQL).
- Tokens are created by the demo seed only; there is no sign-up, invitation
  or token management screen.
- The web app has no screens for catalog editing, CSV import, creating
  scenarios or reading explanations — those exist in the API only.
- Closing an order short, supplier returns and correcting a receipt (other
  than an inventory `correction` movement) are not handled.
- Only the mock explanation model exists; a real model adapter would need its
  own prompt evaluation before use.

## Next risks

- **Concurrency under load.** Row locks and advisory locks are tested with a
  handful of parallel requests, not with sustained traffic.
- **Time zones.** Demand days and lead times are counted in UTC; merchants in
  other zones will see day boundaries shifted.
- **Small samples.** Lead-time statistics with fewer than a few deliveries are
  marked `insufficient_data`, but a reviewer can still approve a proposal
  that leans on a thin history.
- **Explanation drift.** Citation checks catch wrong numbers, not misleading
  wording that uses correct numbers.

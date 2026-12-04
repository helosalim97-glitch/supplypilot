# Demo script

A ten-minute walkthrough of the demo organization, first in the browser, then
the same steps over the API with `scripts/demo.py`. Set up and seed first:
[setup guide](setup.md).

The numbers below are what a freshly seeded database shows. They depend only on
the seed, so they are the same on every machine, apart from ids and dates.

## In the browser

Sign in at <http://localhost:3000/sign-in> with the token the seed printed for
each role as you go.

| # | Who | Where | What to show |
|---|---|---|---|
| 1 | Viewer (victor) | Organizations → Harbor & Pine Goods (demo) | Read-only: no status buttons, no "Run reorder check" |
| 2 | Manager (marco) | Purchase orders → PO-000021 | Submitted by Bea for the North depot: 60 × MUG-12, 120 × FILTER-100. **Approve** it. Approving your own order is refused, so this needs a second person |
| 3 | Buyer (bea) | PO-000021 → Receive | Enter 30 for MUG-12 and leave FILTER-100 blank, delivery note `DN-DEMO-1`. The order becomes *partially received*; the audit trail shows created → submitted → approved → goods received |
| 4 | Manager | Reorders → **Run reorder check** | 2 new proposals: KETTLE-15 at MAIN (6 on hand, order 26) and TEA-EG at MAIN (35 on hand, order 57). Skipped pairs list why (above reorder point) |
| 5 | Manager | Reorders → KETTLE-15 | Each step of the calculation with its numbers: demand ≈ 0.93/day over 90 days, lead time 13.33 days from 6 deliveries, supplier rated **erratic**, safety stock 13, reorder point 26 |
| 6 | Manager | Scenarios → Demand spike → Run v1 | Create the scenario with the call below first (the web app has no create form yet). Demand ×1.8: reorders go from 2 to 5 and units to order from 83 to 325. Nothing is ordered — a scenario only compares |
| 7 | Manager | Reorders → KETTLE-15 → Approve | A **draft** PO-000022 opens for 26 units at the SKU's unit cost; a buyer still has to submit it and a manager approve it |

Step 6 needs the scenario to exist. With the manager token and the
organization id from `GET /v1/me/organizations`:

```bash
curl -X POST localhost:3001/v1/organizations/$ORG/scenarios \
  -H "Authorization: Bearer $MANAGER_TOKEN" -H "Content-Type: application/json" \
  -d '{ "name": "Demand spike", "adjustments": { "demandMultiplier": 1.8 } }'
```

Points worth saying out loud:

- Stock only changes through ledger events; the receipt in step 3 added one
  `receipt` event. Sending the same delivery again (same idempotency key)
  books nothing.
- The reorder numbers come from ordinary formulas in the worker, not from a
  model. Compare SLOWBOAT (slow but consistent: safety stock covers little
  variation) with ERRATIC (similar mean lead time, much larger spread).
- Every page checks the role on the server; the hidden buttons are only a
  convenience.

## Over the API

`scripts/demo.py` runs steps 2–7 plus an AI explanation (API only for now;
the web app doesn't show explanations yet) with only the HTTP API and the
Python standard library:

```bash
DEMO_MANAGER_TOKEN=sp_demo_… DEMO_BUYER_TOKEN=sp_demo_… pnpm demo
```

Output on a fresh seed (abridged):

```text
3. Approve the waiting purchase order, then receive part of it
   PO-000021 approved by the manager; buyer received 30 × MUG-12 (201)
   Same delivery sent again: 200, Idempotent-Replayed=true; order is now partially_received with 30 units received
   Audit trail: created → submitted → approved → goods_received

4. Run the reorder check (the worker does the maths)
   created 2, unchanged 0, superseded 0, skipped 7
   KETTLE-15   MAIN   on hand    6, reorder point   26, safety stock  13 → order 26 (lead time 13.33 d, erratic)
   TEA-EG      MAIN   on hand   35, reorder point   67, safety stock  13 → order 57 (lead time 14.33 d, consistent)

5. Explain the KETTLE-15 proposal (draft text that cites the numbers)
   - Ordering 26 brings the inventory position from 6 towards the order-up-to level of 32.  [proposal.suggested_qty, stock.position, calc.order_up_to]
   - The inventory position of 6 is at or below the reorder point of 26, so a new order is due.  [stock.position, calc.reorder_point]
   …
   Explanation accepted by the manager (it never changes the proposal).

6. Simulate a demand spike
   'Demo spike 8fd598' ×1.8: reorders 2 → 5, order units 83 → 325

7. Approve the KETTLE-15 proposal into a draft purchase order
   PO-000022 created as draft for 26 units; a buyer submits it next.
```

The explanation in step 5 comes from the deterministic mock model
(`EXPLANATION_MODEL=mock`). Every sentence lists the evidence ids it cites, and
the API refuses a reply whose numbers don't match the cited facts; see
[Reorder explanations](../apps/api/README.md#reorder-explanations).

The script changes the data. Run it again and it skips the approval (nothing
is waiting), keeps the unchanged TEA-EG proposal and continues with that one.
To start over, drop and recreate the database, then `pnpm db:migrate` and
`pnpm demo:seed`.

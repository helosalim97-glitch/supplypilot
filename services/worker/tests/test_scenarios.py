from datetime import date

import pytest

from supplypilot_worker.lead_times import summarize as lead_summary
from supplypilot_worker.proposals import (NO_DEMAND, NO_LEAD_TIME_HISTORY, NO_PREFERRED_SUPPLIER,
                                          CandidateParams, StockPosition)
from supplypilot_worker.scenarios import (NEWLY_REORDER, NO_LONGER_REORDER, NO_REORDER,
                                          STILL_REORDER, Adjustments, ScenarioError, simulate,
                                          summarize)

LAST_DAY = date(2026, 6, 30)
PARAMS = CandidateParams(demand_window_days=30, service_level=0.95, review_period_days=7)
SUPPLIER = "sup-steady"
STATS = {SUPPLIER: lead_summary([6, 7, 6, 7, 6])}  # mean 6.4 days


def position(sku, on_hand, supplier=SUPPLIER):
    return StockPosition(sku_id=sku, sku_code=sku.upper(), warehouse_id="wh-1",
                         warehouse_code="WH-1", supplier_id=supplier, supplier_archived=False,
                         on_hand=on_hand, on_order=0)


def steady(units=4):
    return {date(2026, 6, day): units for day in range(1, 31)}


def run(positions, adjustments, issues=None):
    issues = issues if issues is not None else {(p.sku_id, "wh-1"): steady() for p in positions}
    return simulate(positions, issues, STATS, PARAMS, LAST_DAY, adjustments)


def test_no_adjustments_gives_the_baseline_twice():
    [outcome], skipped = run([position("low", 10)], Adjustments())
    assert skipped == []
    assert outcome.scenario == outcome.baseline
    assert outcome.change == STILL_REORDER


def test_demand_spike_turns_a_full_pair_into_a_reorder():
    # 200 on hand covers 4/day easily; at 10x (40/day) the reorder point passes 200.
    [outcome], _ = run([position("full", 200)], Adjustments(demand_multiplier=10))
    assert outcome.baseline.should_reorder is False
    assert outcome.scenario.mean_daily_demand == 40
    assert outcome.scenario.reorder_point > 200
    assert outcome.change == NEWLY_REORDER
    assert outcome.scenario.suggested_order_qty == outcome.scenario.order_up_to - 200


def test_demand_drop_can_remove_a_reorder():
    [outcome], _ = run([position("low", 10)], Adjustments(demand_multiplier=0.1))
    # 0.4/day: lead-time demand under 3 units, so 10 on hand is enough.
    assert outcome.change == NO_LONGER_REORDER
    assert outcome.scenario.suggested_order_qty == 0


def test_per_sku_multiplier_overrides_the_global_one():
    positions = [position("a", 200), position("b", 200)]
    outcomes, _ = run(positions, Adjustments(demand_multiplier=1.0,
                                             sku_demand_multipliers={"b": 10.0}))
    by_sku = {o.position.sku_id: o for o in outcomes}
    assert by_sku["a"].demand_multiplier == 1.0 and by_sku["a"].change == NO_REORDER
    assert by_sku["b"].demand_multiplier == 10.0 and by_sku["b"].change == NEWLY_REORDER


def test_lead_time_shift_moves_the_reorder_point_and_is_floored_at_zero():
    [later], _ = run([position("x", 60)], Adjustments(lead_time_shift_days=10))
    assert later.scenario_lead_time_days == pytest.approx(16.4)
    assert later.scenario.lead_time_days == pytest.approx(16.4)
    assert later.scenario.reorder_point > later.baseline.reorder_point
    # 60 units at 4/day = 15 days of cover, shorter than a 16.4-day lead time.
    assert later.stockout_risk is True and later.change == NEWLY_REORDER

    [faster], _ = run([position("x", 60)], Adjustments(lead_time_shift_days=-30))
    assert faster.scenario.lead_time_days == 0


def test_skips_pairs_without_the_facts_or_any_demand():
    positions = [position("orphan", 0, supplier=None), position("new", 0, supplier="sup-new"),
                 position("quiet", 0)]
    outcomes, skipped = run(positions, Adjustments(demand_multiplier=3), issues={})
    assert outcomes == []
    assert [s.reason for s in skipped] == [NO_PREFERRED_SUPPLIER, NO_LEAD_TIME_HISTORY, NO_DEMAND]


def test_zero_multiplier_keeps_pairs_with_observed_demand():
    [outcome], skipped = run([position("low", 10)], Adjustments(demand_multiplier=0))
    assert skipped == []
    assert outcome.scenario.mean_daily_demand == 0
    assert outcome.change == NO_LONGER_REORDER and outcome.stockout_risk is False


def test_summary_counts_both_sides():
    positions = [position("low", 10), position("full", 200), position("mid", 60)]
    outcomes, skipped = run(positions, Adjustments(demand_multiplier=10))
    summary = summarize(outcomes, skipped)
    assert summary.pairs == 3 and summary.skipped == 0
    assert summary.baseline_reorders == 1 and summary.scenario_reorders == 3
    assert summary.newly_reorder == 2 and summary.no_longer_reorder == 0
    assert summary.baseline_order_units == outcomes[0].baseline.suggested_order_qty
    assert summary.scenario_order_units == sum(o.scenario.suggested_order_qty for o in outcomes)
    assert summary.baseline_stockout_risks == 1  # 10 units = 2.5 days < 6.4
    assert summary.scenario_stockout_risks == 3


@pytest.mark.parametrize("adjustments, field", [
    (Adjustments(demand_multiplier=-0.1), "demandMultiplier"),
    (Adjustments(demand_multiplier=10.5), "demandMultiplier"),
    (Adjustments(sku_demand_multipliers={"a": 11}), "skuDemandMultipliers.a"),
    (Adjustments(sku_demand_multipliers={str(i): 1 for i in range(501)}), "skuDemandMultipliers"),
    (Adjustments(lead_time_shift_days=-121), "leadTimeShiftDays"),
])
def test_rejects_adjustments_out_of_range(adjustments, field):
    with pytest.raises(ScenarioError) as error:
        run([position("low", 10)], adjustments)
    assert error.value.field == field

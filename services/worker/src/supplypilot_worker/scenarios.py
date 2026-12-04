"""Demand scenarios: what would the reorder picture look like if demand or lead times changed?

A scenario scales the observed daily demand (for every SKU, or per SKU) and
shifts the preferred suppliers' observed mean lead time. For every stocked
SKU/warehouse pair the reorder-point calculator runs twice on the same facts,
once as observed (the baseline) and once with the scenario applied, so the
two answers can be compared line by line.

Nothing is written and nothing is ordered: the API stores the comparison as a
snapshot of the scenario version it was run for.

Everything here is pure and deterministic.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import date

from .lead_times import LeadTimeStats
from .proposals import (NO_DEMAND, NO_LEAD_TIME_HISTORY, NO_PREFERRED_SUPPLIER, SUPPLIER_ARCHIVED,
                        CandidateParams, Skipped, StockPosition, demand_series)
from .reorder import MAX_LEAD_TIME_DAYS, LeadTime, ReorderInput, ReorderResult, calculate

MIN_DEMAND_MULTIPLIER = 0.0
MAX_DEMAND_MULTIPLIER = 10.0
MAX_LEAD_TIME_SHIFT_DAYS = 120.0
MAX_SKU_OVERRIDES = 500

# How a pair's answer changes under the scenario.
NEWLY_REORDER = "newly_reorder"
NO_LONGER_REORDER = "no_longer_reorder"
STILL_REORDER = "still_reorder"
NO_REORDER = "no_reorder"


class ScenarioError(ValueError):
    """Adjustments outside the supported range."""

    def __init__(self, field_name: str, message: str) -> None:
        super().__init__(f"{field_name}: {message}")
        self.field = field_name
        self.message = message


@dataclass(frozen=True)
class Adjustments:
    """What the scenario changes; the defaults change nothing."""

    demand_multiplier: float = 1.0
    # Per-SKU multipliers replace `demand_multiplier` for that SKU at every warehouse.
    sku_demand_multipliers: Mapping[str, float] = field(default_factory=dict)
    # Added to each supplier's observed mean lead time (negative = faster), floored at 0.
    lead_time_shift_days: float = 0.0

    def validate(self) -> None:
        def multiplier(name: str, value: float) -> None:
            if not MIN_DEMAND_MULTIPLIER <= value <= MAX_DEMAND_MULTIPLIER:
                raise ScenarioError(name, f"must be from {MIN_DEMAND_MULTIPLIER:g} to "
                                          f"{MAX_DEMAND_MULTIPLIER:g}")

        multiplier("demandMultiplier", self.demand_multiplier)
        if len(self.sku_demand_multipliers) > MAX_SKU_OVERRIDES:
            raise ScenarioError("skuDemandMultipliers", f"at most {MAX_SKU_OVERRIDES} entries")
        for sku_id, value in self.sku_demand_multipliers.items():
            multiplier(f"skuDemandMultipliers.{sku_id}", value)
        if abs(self.lead_time_shift_days) > MAX_LEAD_TIME_SHIFT_DAYS:
            raise ScenarioError("leadTimeShiftDays",
                                f"must be from -{MAX_LEAD_TIME_SHIFT_DAYS:g} to "
                                f"{MAX_LEAD_TIME_SHIFT_DAYS:g}")

    def multiplier_for(self, sku_id: str) -> float:
        return self.sku_demand_multipliers.get(sku_id, self.demand_multiplier)


@dataclass(frozen=True)
class PairOutcome:
    position: StockPosition
    lead_time: LeadTimeStats
    demand_multiplier: float
    scenario_lead_time_days: float
    baseline: ReorderResult
    scenario: ReorderResult

    @property
    def change(self) -> str:
        before, after = self.baseline.should_reorder, self.scenario.should_reorder
        if after and not before:
            return NEWLY_REORDER
        if before and not after:
            return NO_LONGER_REORDER
        return STILL_REORDER if after else NO_REORDER

    @property
    def stockout_risk(self) -> bool:
        """Stock on hand runs out before an order placed today would arrive."""
        return _runs_out(self.scenario)


def _runs_out(result: ReorderResult) -> bool:
    cover = result.days_of_cover
    return cover is not None and cover < result.lead_time_days


@dataclass(frozen=True)
class Summary:
    pairs: int
    skipped: int
    baseline_reorders: int
    scenario_reorders: int
    newly_reorder: int
    no_longer_reorder: int
    baseline_order_units: int
    scenario_order_units: int
    baseline_stockout_risks: int
    scenario_stockout_risks: int


def _shifted(mean_days: float, shift: float) -> float:
    return min(max(mean_days + shift, 0.0), float(MAX_LEAD_TIME_DAYS))


def simulate(
    positions: Iterable[StockPosition],
    issues: Mapping[tuple[str, str], Mapping[date, int]],
    lead_times: Mapping[str, LeadTimeStats],
    params: CandidateParams,
    last_day: date,
    adjustments: Adjustments,
) -> tuple[list[PairOutcome], list[Skipped]]:
    """Baseline and scenario answers for every pair that has the facts to be calculated.

    Pairs are skipped for the same reasons as a reorder run (no or archived
    preferred supplier, no lead-time history), and for `no_demand` when the
    pair has no demand either as observed or under the scenario.
    """
    adjustments.validate()
    outcomes: list[PairOutcome] = []
    skipped: list[Skipped] = []
    for position in positions:
        if position.supplier_id is None:
            skipped.append(Skipped(position, NO_PREFERRED_SUPPLIER))
            continue
        if position.supplier_archived:
            skipped.append(Skipped(position, SUPPLIER_ARCHIVED))
            continue
        stats = lead_times.get(position.supplier_id)
        if stats is None or stats.sample_count == 0 or stats.mean_days is None:
            skipped.append(Skipped(position, NO_LEAD_TIME_HISTORY))
            continue

        observed = demand_series(issues.get((position.sku_id, position.warehouse_id), {}),
                                 last_day, params.demand_window_days)
        factor = adjustments.multiplier_for(position.sku_id)
        scenario_demand = [day * factor for day in observed]
        if not any(observed) and not any(scenario_demand):
            skipped.append(Skipped(position, NO_DEMAND))
            continue

        spread = stats.std_dev_days or 0.0
        lead_days = _shifted(stats.mean_days, adjustments.lead_time_shift_days)

        outcomes.append(PairOutcome(
            position, stats, factor, lead_days,
            _reorder(position, params, observed, stats.mean_days, spread),
            _reorder(position, params, scenario_demand, lead_days, spread),
        ))
    return outcomes, skipped


def _reorder(position: StockPosition, params: CandidateParams, demand: list[float],
             mean_days: float, spread_days: float) -> ReorderResult:
    return calculate(ReorderInput(
        daily_demand=demand,
        lead_time=LeadTime(mean_days, spread_days, "observed"),
        on_hand=position.on_hand,
        on_order=position.on_order,
        service_level=params.service_level,
        review_period_days=params.review_period_days,
    ))


def summarize(outcomes: list[PairOutcome], skipped: list[Skipped]) -> Summary:
    changes = [o.change for o in outcomes]
    baseline_risks = sum(1 for o in outcomes if _runs_out(o.baseline))
    return Summary(
        pairs=len(outcomes),
        skipped=len(skipped),
        baseline_reorders=sum(1 for o in outcomes if o.baseline.should_reorder),
        scenario_reorders=sum(1 for o in outcomes if o.scenario.should_reorder),
        newly_reorder=changes.count(NEWLY_REORDER),
        no_longer_reorder=changes.count(NO_LONGER_REORDER),
        baseline_order_units=sum(o.baseline.suggested_order_qty for o in outcomes),
        scenario_order_units=sum(o.scenario.suggested_order_qty for o in outcomes),
        baseline_stockout_risks=baseline_risks,
        scenario_stockout_risks=sum(1 for o in outcomes if o.stockout_risk),
    )

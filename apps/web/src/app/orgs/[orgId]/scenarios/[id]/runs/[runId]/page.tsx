import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { apiFetchOrNull } from '@/lib/api';
import { isUuid, requireMembership } from '@/lib/organizations';
import { formatDateTime } from '@/lib/purchase-orders';
import { describeSkipReason, fmt } from '@/lib/reorders';
import {
  PAIR_CHANGES,
  PAIR_CHANGE_LABELS,
  describeAdjustments,
  filterPairs,
  isPairChange,
  readPair,
  signed,
  sortPairs,
  summaryRows,
  type DemandScenarioDetail,
  type ScenarioRun,
} from '@/lib/scenarios';
import { OrgNav } from '../../../../org-nav';

export const metadata: Metadata = { title: 'Scenario results' };

function deltaClass(before: number, after: number): string | undefined {
  if (after === before) return undefined;
  return after > before ? 'delta-up' : 'delta-down';
}

export default async function ScenarioRunPage({
  params,
  searchParams,
}: {
  params: Promise<{ orgId: string; id: string; runId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { orgId, id, runId } = await params;
  const membership = await requireMembership(orgId);
  if (!isUuid(id) || !isUuid(runId)) notFound();
  const path = `/v1/organizations/${orgId}/scenarios/${id}`;
  const [scenario, found] = await Promise.all([
    apiFetchOrNull<{ data: DemandScenarioDetail }>(path),
    apiFetchOrNull<{ data: ScenarioRun }>(`${path}/runs/${runId}`),
  ]);
  if (!scenario || !found) notFound();
  const run = found.data;
  const s = scenario.data;

  const { change: rawChange } = await searchParams;
  const change = isPairChange(rawChange) ? rawChange : null;
  const allPairs = sortPairs(run.pairs.map(readPair));
  const pairs = filterPairs(allPairs, change);
  const base = `/orgs/${orgId}/scenarios/${id}/runs/${runId}`;
  const countOf = (c: (typeof PAIR_CHANGES)[number]) => allPairs.filter((p) => p.change === c).length;

  return (
    <article>
      <p className="breadcrumbs">
        <Link href="/orgs">Organizations</Link> /{' '}
        <Link href={`/orgs/${orgId}/scenarios`}>{membership.name}: scenarios</Link> /{' '}
        <Link href={`/orgs/${orgId}/scenarios/${id}`}>{s.name}</Link> / v{run.version} results
      </p>
      <OrgNav orgId={orgId} current="scenarios" />
      <h1>
        {s.name} <span className="muted">v{run.version}</span>
      </h1>
      <p className="muted">
        Facts as of {formatDateTime(run.asOf)} · run {formatDateTime(run.createdAt)} · result
        digest {run.resultDigest.slice(0, 12)}…
      </p>
      <ul>
        {describeAdjustments(run.adjustments).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>

      <h2>Baseline vs scenario</h2>
      <table className="data-table">
        <thead>
          <tr>
            <th scope="col">Measure</th>
            <th scope="col" className="num">Baseline</th>
            <th scope="col" className="num">Scenario</th>
            <th scope="col" className="num">Change</th>
          </tr>
        </thead>
        <tbody>
          {summaryRows(run.summary).map((row) => (
            <tr key={row.label}>
              <th scope="row">{row.label}</th>
              <td className="num">{row.baseline}</td>
              <td className="num">{row.scenario}</td>
              <td className={`num ${deltaClass(row.baseline, row.scenario) ?? ''}`}>{row.delta}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">
        {run.summary.pairs} stocked SKU/warehouse pairs compared; {run.summary.newlyReorder} would
        newly need a reorder and {run.summary.noLongerReorder} would no longer need one.
      </p>

      <h2>Per SKU and warehouse</h2>
      <nav aria-label="Filter by change" className="filters">
        <Link href={base} aria-current={change === null ? 'page' : undefined}>
          All ({allPairs.length})
        </Link>
        {PAIR_CHANGES.map((c) => (
          <Link key={c} href={`${base}?change=${c}`} aria-current={change === c ? 'page' : undefined}>
            {PAIR_CHANGE_LABELS[c]} ({countOf(c)})
          </Link>
        ))}
      </nav>
      {pairs.length === 0 ? (
        <p className="empty">No pairs in this group.</p>
      ) : (
        <table className="data-table">
          <caption className="visually-hidden">
            Pairs that changed first, then stock-out risks, then by size of the change
          </caption>
          <thead>
            <tr>
              <th scope="col">SKU @ warehouse</th>
              <th scope="col">Outcome</th>
              <th scope="col" className="num">On hand + on order</th>
              <th scope="col" className="num">Daily demand</th>
              <th scope="col" className="num">Lead time (days)</th>
              <th scope="col" className="num">Reorder point</th>
              <th scope="col" className="num">Order qty</th>
            </tr>
          </thead>
          <tbody>
            {pairs.map((p) => (
              <tr key={`${p.skuId}/${p.warehouseCode}`}>
                <th scope="row">
                  {p.skuCode} @ {p.warehouseCode}
                  {p.stockoutRisk && (
                    <div className="risk small">Runs out before a new order would arrive</div>
                  )}
                </th>
                <td>{p.change ? PAIR_CHANGE_LABELS[p.change] : '—'}</td>
                <td className="num">
                  {p.onHand} + {p.onOrder}
                </td>
                <td className="num">
                  {fmt(p.baseline.meanDailyDemand, 2)} → {fmt(p.scenario.meanDailyDemand, 2)}
                </td>
                <td className="num">
                  {fmt(p.baseline.leadTimeDays, 1)} → {fmt(p.scenario.leadTimeDays, 1)}
                </td>
                <td className="num">
                  {fmt(p.baseline.reorderPoint, 0)} → {fmt(p.scenario.reorderPoint, 0)}
                </td>
                <td
                  className={`num ${deltaClass(p.baseline.suggestedOrderQty, p.scenario.suggestedOrderQty) ?? ''}`}
                >
                  {p.baseline.suggestedOrderQty} → {p.scenario.suggestedOrderQty} (
                  {signed(p.scenario.suggestedOrderQty - p.baseline.suggestedOrderQty)})
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {run.skipped.length > 0 && (
        <details>
          <summary>{run.skipped.length} pairs not compared</summary>
          <ul>
            {run.skipped.map((raw, i) => (
              <li key={i}>
                {String(raw.skuCode ?? '?')} @ {String(raw.warehouseCode ?? '?')}:{' '}
                {describeSkipReason(String(raw.reason ?? 'unknown'))}
              </li>
            ))}
          </ul>
        </details>
      )}
    </article>
  );
}

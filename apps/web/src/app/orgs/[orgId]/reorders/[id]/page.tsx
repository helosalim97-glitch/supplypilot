import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { apiFetchOrNull } from '@/lib/api';
import { isUuid, requireMembership } from '@/lib/organizations';
import { formatDateTime } from '@/lib/purchase-orders';
import {
  PROPOSAL_STATUS_LABELS,
  calculationSteps,
  canManageReorders,
  describeWarning,
  fmt,
  pct,
  readEvidence,
  type ReorderProposal,
} from '@/lib/reorders';
import { OrgNav } from '../../org-nav';
import { DecisionForms } from './decision-forms';

export const metadata: Metadata = { title: 'Reorder proposal' };

export default async function ReorderProposalPage({
  params,
  searchParams,
}: {
  params: Promise<{ orgId: string; id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { orgId, id } = await params;
  const membership = await requireMembership(orgId);
  if (!isUuid(id)) notFound();
  const found = await apiFetchOrNull<{ data: ReorderProposal }>(
    `/v1/organizations/${orgId}/reorders/${id}`,
  );
  if (!found) notFound();
  const p = found.data;
  const e = readEvidence(p.evidence);
  const steps = calculationSteps(p, e);
  const { notice } = await searchParams;

  return (
    <article>
      <p className="breadcrumbs">
        <Link href="/orgs">Organizations</Link> /{' '}
        <Link href={`/orgs/${orgId}/reorders`}>{membership.name}: reorders</Link> / {p.skuCode} @{' '}
        {p.warehouseCode}
      </p>
      <OrgNav orgId={orgId} current="reorders" />
      <header className="page-header">
        <h1>
          Reorder {p.skuCode} — {p.skuName}{' '}
          <span className={`status status-${p.status}`}>{PROPOSAL_STATUS_LABELS[p.status]}</span>
        </h1>
      </header>
      {notice === 'rejected' && (
        <p className="notice success" role="status">
          Proposal rejected.
        </p>
      )}

      <dl className="facts">
        <div>
          <dt>Suggested order</dt>
          <dd>
            <strong>
              {p.suggestedQty} {p.unit}
            </strong>
          </dd>
        </div>
        <div>
          <dt>Warehouse</dt>
          <dd>{p.warehouseCode}</dd>
        </div>
        <div>
          <dt>Preferred supplier</dt>
          <dd>{p.supplierCode}</dd>
        </div>
        <div>
          <dt>On hand / on order</dt>
          <dd>
            {p.onHand} / {p.onOrder}
          </dd>
        </div>
        <div>
          <dt>Days of cover</dt>
          <dd>{fmt(e.daysOfCover, 1)}</dd>
        </div>
        <div>
          <dt>Calculated</dt>
          <dd>{formatDateTime(p.calculatedAt)}</dd>
        </div>
      </dl>

      {p.warnings.length > 0 && (
        <section className="notice warning" aria-labelledby="warnings-heading">
          <h2 id="warnings-heading" className="small">
            Check before approving
          </h2>
          <ul className="warnings">
            {p.warnings.map((w) => (
              <li key={w}>{describeWarning(w)}</li>
            ))}
          </ul>
        </section>
      )}

      {p.status === 'approved' && (
        <p className="notice success">
          Approved {p.decidedAt && formatDateTime(p.decidedAt)} for {p.approvedQty ?? p.suggestedQty}{' '}
          {p.unit}
          {p.purchaseOrderId && p.purchaseOrderNumber && (
            <>
              {' '}
              as{' '}
              <Link href={`/orgs/${orgId}/purchase-orders/${p.purchaseOrderId}`}>
                {p.purchaseOrderNumber}
              </Link>
            </>
          )}
          .{p.decisionReason && <> “{p.decisionReason}”</>}
        </p>
      )}
      {p.status === 'rejected' && (
        <p className="notice warning">
          Rejected {p.decidedAt && formatDateTime(p.decidedAt)}: “{p.decisionReason}”
        </p>
      )}
      {p.status === 'superseded' && (
        <p className="notice warning">
          Superseded {p.supersededAt && formatDateTime(p.supersededAt)} by a later reorder check —
          the numbers below are no longer current.
        </p>
      )}

      <h2>Demand</h2>
      <dl className="facts">
        <div>
          <dt>Window</dt>
          <dd>
            {fmt(e.parameters.demandWindowDays, 0)} days
            {e.parameters.demandFrom && <> from {e.parameters.demandFrom.slice(0, 10)}</>}
          </dd>
        </div>
        <div>
          <dt>Days with history</dt>
          <dd>{fmt(e.demandDays, 0)}</dd>
        </div>
        <div>
          <dt>Mean daily demand (d)</dt>
          <dd>
            {fmt(e.meanDailyDemand, 3)} {p.unit}
          </dd>
        </div>
        <div>
          <dt>Daily std dev (σd)</dt>
          <dd>{fmt(e.demandStdDev, 3)}</dd>
        </div>
      </dl>

      <h2>Supplier lead time</h2>
      <dl className="facts">
        <div>
          <dt>Used in the calculation (L)</dt>
          <dd>
            {fmt(e.leadTimeDays)} days{' '}
            <span className="muted small">({e.leadTimeSource ?? 'unknown source'})</span>
          </dd>
        </div>
        <div>
          <dt>Std dev (σL)</dt>
          <dd>{fmt(e.leadTimeStdDev)} days</dd>
        </div>
        <div>
          <dt>Received orders measured</dt>
          <dd>{fmt(e.leadTime.sampleCount, 0)}</dd>
        </div>
        <div>
          <dt>Median / p90</dt>
          <dd>
            {fmt(e.leadTime.p50Days)} / {fmt(e.leadTime.p90Days)} days
          </dd>
        </div>
        <div>
          <dt>On time</dt>
          <dd>{pct(e.leadTime.onTimeRate)}</dd>
        </div>
        <div>
          <dt>Reliability</dt>
          <dd>{e.leadTime.reliability?.replace(/_/g, ' ') ?? '—'}</dd>
        </div>
      </dl>

      <h2>How the quantity was worked out</h2>
      <p className="muted small">
        Service level {pct(e.serviceLevel)} (z = {fmt(e.z, 4)}), review period{' '}
        {fmt(e.parameters.reviewPeriodDays)} days (R). Results are rounded up to whole units.
      </p>
      <table className="data-table">
        <thead>
          <tr>
            <th scope="col">Step</th>
            <th scope="col">Formula</th>
            <th scope="col">With these numbers</th>
            <th scope="col" className="num">Result</th>
          </tr>
        </thead>
        <tbody>
          {steps.map((step) => (
            <tr key={step.label}>
              <th scope="row">{step.label}</th>
              <td className="formula">{step.formula}</td>
              <td className="formula">{step.worked}</td>
              <td className="num">
                <strong>{step.result}</strong>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">Inputs digest {p.inputsDigest.slice(0, 12)}…</p>

      {p.status === 'pending' && canManageReorders(membership.role) && (
        <section className="panel" aria-labelledby="decide-heading">
          <h2 id="decide-heading">Decide</h2>
          <DecisionForms
            orgId={orgId}
            proposalId={p.id}
            suggestedQty={p.suggestedQty}
            unit={p.unit}
          />
        </section>
      )}
    </article>
  );
}

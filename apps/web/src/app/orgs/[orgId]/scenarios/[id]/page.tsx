import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { apiFetchOrNull } from '@/lib/api';
import { isUuid, requireMembership } from '@/lib/organizations';
import { formatDateTime } from '@/lib/purchase-orders';
import { canManageReorders } from '@/lib/reorders';
import {
  describeAdjustments,
  signed,
  type DemandScenarioDetail,
  type ScenarioRunListItem,
} from '@/lib/scenarios';
import { OrgNav } from '../../org-nav';
import { RunButton } from './run-button';

export const metadata: Metadata = { title: 'Demand scenario' };

export default async function ScenarioPage({
  params,
}: {
  params: Promise<{ orgId: string; id: string }>;
}) {
  const { orgId, id } = await params;
  const membership = await requireMembership(orgId);
  if (!isUuid(id)) notFound();
  const path = `/v1/organizations/${orgId}/scenarios/${id}`;
  const [scenario, runs] = await Promise.all([
    apiFetchOrNull<{ data: DemandScenarioDetail }>(path),
    apiFetchOrNull<{ data: ScenarioRunListItem[] }>(`${path}/runs?limit=50&offset=0`),
  ]);
  if (!scenario || !runs) notFound();
  const s = scenario.data;
  const canRun = canManageReorders(membership.role);

  return (
    <article>
      <p className="breadcrumbs">
        <Link href="/orgs">Organizations</Link> /{' '}
        <Link href={`/orgs/${orgId}/scenarios`}>{membership.name}: scenarios</Link> / {s.name}
      </p>
      <OrgNav orgId={orgId} current="scenarios" />
      <h1>{s.name}</h1>
      {s.description && <p>{s.description}</p>}

      <h2>Versions</h2>
      <table className="data-table">
        <thead>
          <tr>
            <th scope="col">Version</th>
            <th scope="col">Changes</th>
            <th scope="col">Note</th>
            <th scope="col">Saved</th>
            {canRun && <th scope="col">Run</th>}
          </tr>
        </thead>
        <tbody>
          {s.versions.map((v) => (
            <tr key={v.version}>
              <th scope="row">
                v{v.version}
                {v.version === s.latestVersion && <span className="muted small"> (latest)</span>}
              </th>
              <td>
                <ul className="small">
                  {describeAdjustments(v.adjustments).map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </td>
              <td>{v.note ?? '—'}</td>
              <td>{formatDateTime(v.createdAt)}</td>
              {canRun && (
                <td>
                  <RunButton orgId={orgId} scenarioId={s.id} version={v.version} />
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>

      <h2>Results</h2>
      {runs.data.length === 0 ? (
        <p className="empty">
          This scenario hasn&apos;t been run yet.{canRun ? ' Run a version above.' : ''}
        </p>
      ) : (
        <table className="data-table">
          <caption className="visually-hidden">Stored runs, newest first</caption>
          <thead>
            <tr>
              <th scope="col">Facts as of</th>
              <th scope="col">Version</th>
              <th scope="col" className="num">Pairs to reorder</th>
              <th scope="col" className="num">Units to order</th>
              <th scope="col" className="num">Stock-out risks</th>
            </tr>
          </thead>
          <tbody>
            {runs.data.map((run) => (
              <tr key={run.id}>
                <th scope="row">
                  <Link href={`/orgs/${orgId}/scenarios/${s.id}/runs/${run.id}`}>
                    {formatDateTime(run.asOf)}
                  </Link>
                </th>
                <td>v{run.version}</td>
                <td className="num">
                  {run.summary.scenarioReorders} (
                  {signed(run.summary.scenarioReorders - run.summary.baselineReorders)})
                </td>
                <td className="num">
                  {run.summary.scenarioOrderUnits} (
                  {signed(run.summary.scenarioOrderUnits - run.summary.baselineOrderUnits)})
                </td>
                <td className="num">
                  {run.summary.scenarioStockoutRisks} (
                  {signed(run.summary.scenarioStockoutRisks - run.summary.baselineStockoutRisks)})
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </article>
  );
}

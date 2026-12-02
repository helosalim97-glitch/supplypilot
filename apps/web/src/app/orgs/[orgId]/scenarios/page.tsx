import type { Metadata } from 'next';
import Link from 'next/link';
import { apiFetch } from '@/lib/api';
import { requireMembership } from '@/lib/organizations';
import { formatDateTime } from '@/lib/purchase-orders';
import type { DemandScenario } from '@/lib/scenarios';
import { OrgNav } from '../org-nav';

export const metadata: Metadata = { title: 'Demand scenarios' };

const LIMIT = 50;

export default async function ScenariosPage({ params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  const membership = await requireMembership(orgId);
  const { data: scenarios, page } = await apiFetch<{
    data: DemandScenario[];
    page: { hasMore: boolean };
  }>(`/v1/organizations/${orgId}/scenarios?limit=${LIMIT}&offset=0`);

  return (
    <section>
      <p className="breadcrumbs">
        <Link href="/orgs">Organizations</Link> / {membership.name}
      </p>
      <OrgNav orgId={orgId} current="scenarios" />
      <h1>Demand scenarios</h1>
      <p className="muted">
        What-if versions of demand and lead times. Running one compares today&apos;s reorder answers
        with the scenario&apos;s; it never creates proposals or orders.
      </p>

      {scenarios.length === 0 ? (
        <p className="empty">No scenarios yet.</p>
      ) : (
        <table className="data-table">
          <caption className="visually-hidden">Scenarios, most recently changed first</caption>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Description</th>
              <th scope="col" className="num">Latest version</th>
              <th scope="col">Changed</th>
            </tr>
          </thead>
          <tbody>
            {scenarios.map((s) => (
              <tr key={s.id}>
                <th scope="row">
                  <Link href={`/orgs/${orgId}/scenarios/${s.id}`}>{s.name}</Link>
                </th>
                <td>{s.description ?? '—'}</td>
                <td className="num">v{s.latestVersion}</td>
                <td>{formatDateTime(s.updatedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {page.hasMore && <p className="muted small">Showing the {LIMIT} most recently changed.</p>}
    </section>
  );
}

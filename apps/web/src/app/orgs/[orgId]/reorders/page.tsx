import type { Metadata } from 'next';
import Link from 'next/link';
import { apiFetch } from '@/lib/api';
import { requireMembership } from '@/lib/organizations';
import {
  PROPOSAL_PAGE_SIZE,
  PROPOSAL_STATUSES,
  PROPOSAL_STATUS_LABELS,
  canManageReorders,
  parseProposalListParams,
  proposalApiQuery,
  proposalListHref,
  type ReorderProposal,
} from '@/lib/reorders';
import { formatDateTime } from '@/lib/purchase-orders';
import { OrgNav } from '../org-nav';
import { RunForm } from './run-form';

export const metadata: Metadata = { title: 'Reorder proposals' };

export default async function ReordersPage({
  params,
  searchParams,
}: {
  params: Promise<{ orgId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { orgId } = await params;
  const membership = await requireMembership(orgId);
  const filters = parseProposalListParams(await searchParams);
  const base = `/orgs/${orgId}/reorders`;

  const { data: proposals, page } = await apiFetch<{
    data: ReorderProposal[];
    page: { hasMore: boolean };
  }>(`/v1/organizations/${orgId}/reorders?${proposalApiQuery(filters)}`);

  return (
    <section>
      <p className="breadcrumbs">
        <Link href="/orgs">Organizations</Link> / {membership.name}
      </p>
      <OrgNav orgId={orgId} current="reorders" />
      <h1>Reorder proposals</h1>
      <p className="muted">
        Suggestions from current stock, recent demand and each preferred supplier&apos;s observed
        lead time. Open one to see the numbers behind it.
      </p>

      {canManageReorders(membership.role) && (
        <section className="panel">
          <RunForm orgId={orgId} />
        </section>
      )}

      <nav aria-label="Filter by status" className="filters">
        {PROPOSAL_STATUSES.map((status) => (
          <Link
            key={status}
            href={proposalListHref(base, { status, offset: 0 })}
            aria-current={filters.status === status ? 'page' : undefined}
          >
            {PROPOSAL_STATUS_LABELS[status]}
          </Link>
        ))}
        <Link
          href={proposalListHref(base, { status: null, offset: 0 })}
          aria-current={filters.status === null ? 'page' : undefined}
        >
          All
        </Link>
      </nav>

      {proposals.length === 0 ? (
        <p className="empty">
          {filters.status === 'pending'
            ? 'No proposals are waiting for a decision.'
            : 'No proposals match this filter.'}
        </p>
      ) : (
        <table className="data-table">
          <caption className="visually-hidden">Reorder proposals, newest first</caption>
          <thead>
            <tr>
              <th scope="col">SKU</th>
              <th scope="col">Warehouse</th>
              <th scope="col">Supplier</th>
              <th scope="col">Status</th>
              <th scope="col" className="num">On hand + on order</th>
              <th scope="col" className="num">Reorder point</th>
              <th scope="col" className="num">Suggested</th>
              <th scope="col">Calculated</th>
            </tr>
          </thead>
          <tbody>
            {proposals.map((p) => (
              <tr key={p.id}>
                <th scope="row">
                  <Link href={`${base}/${p.id}`}>
                    {p.skuCode} — {p.skuName}
                  </Link>
                  {p.warnings.length > 0 && (
                    <span className="muted small">
                      {' '}
                      · {p.warnings.length} warning{p.warnings.length === 1 ? '' : 's'}
                    </span>
                  )}
                </th>
                <td>{p.warehouseCode}</td>
                <td>{p.supplierCode}</td>
                <td>
                  <span className={`status status-${p.status}`}>
                    {PROPOSAL_STATUS_LABELS[p.status]}
                  </span>
                </td>
                <td className="num">
                  {p.onHand} + {p.onOrder}
                </td>
                <td className="num">{p.reorderPoint}</td>
                <td className="num">
                  {p.suggestedQty} {p.unit}
                </td>
                <td>{formatDateTime(p.calculatedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <nav aria-label="Pages" className="pager">
        {filters.offset > 0 && (
          <Link
            href={proposalListHref(base, {
              ...filters,
              offset: Math.max(0, filters.offset - PROPOSAL_PAGE_SIZE),
            })}
          >
            ← Newer
          </Link>
        )}
        {page.hasMore && (
          <Link href={proposalListHref(base, { ...filters, offset: filters.offset + PROPOSAL_PAGE_SIZE })}>
            Older →
          </Link>
        )}
      </nav>
    </section>
  );
}

import Link from 'next/link';

const SECTIONS = [
  { key: 'purchase-orders', label: 'Purchase orders' },
  { key: 'reorders', label: 'Reorders' },
  { key: 'scenarios', label: 'Scenarios' },
] as const;

export type OrgSection = (typeof SECTIONS)[number]['key'];

/** Section links inside one organization. */
export function OrgNav({ orgId, current }: { orgId: string; current: OrgSection }) {
  return (
    <nav aria-label="Organization sections" className="org-nav">
      {SECTIONS.map((section) => (
        <Link
          key={section.key}
          href={`/orgs/${orgId}/${section.key}`}
          aria-current={section.key === current ? 'page' : undefined}
        >
          {section.label}
        </Link>
      ))}
    </nav>
  );
}

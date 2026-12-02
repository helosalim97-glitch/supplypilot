'use client';

import { useActionState } from 'react';
import { describeSkipReason, type ReorderRunResult } from '@/lib/reorders';
import { runReorderCheck, type RunState } from './actions';

const INITIAL: RunState = { message: null, result: null };

function RunSummary({ result }: { result: ReorderRunResult }) {
  return (
    <div className="notice success" role="status">
      <p className="small">
        Checked stock as of {result.calculatedAt.slice(0, 16).replace('T', ' ')} UTC:{' '}
        <strong>{result.created}</strong> new, <strong>{result.unchanged}</strong> unchanged,{' '}
        <strong>{result.superseded}</strong> superseded, <strong>{result.skipped.length}</strong>{' '}
        skipped.
      </p>
      {result.skipped.length > 0 && (
        <details>
          <summary>Why pairs were skipped</summary>
          <ul>
            {result.skipped.map((pair) => (
              <li key={`${pair.skuId}/${pair.warehouseId}`}>
                {pair.skuCode} @ {pair.warehouseCode}: {describeSkipReason(pair.reason)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/** Managers only: recompute proposals from current stock, demand and lead times. */
export function RunForm({ orgId }: { orgId: string }) {
  const [state, formAction, pending] = useActionState(runReorderCheck.bind(null, orgId), INITIAL);
  return (
    <form action={formAction} className="stack" aria-label="Run reorder check">
      <button type="submit" disabled={pending}>
        {pending ? 'Checking stock…' : 'Run reorder check'}
      </button>
      <p className="muted small">
        Unchanged proposals are kept; ones whose numbers moved are replaced. Nothing is ordered
        until a manager approves a proposal.
      </p>
      {state.result && <RunSummary result={state.result} />}
      {state.message && (
        <p className="form-error" role="alert">
          {state.message}
        </p>
      )}
    </form>
  );
}

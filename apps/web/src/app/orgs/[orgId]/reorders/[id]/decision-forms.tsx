'use client';

import { useActionState } from 'react';
import { decideProposal, type DecisionState } from '../actions';

const INITIAL: DecisionState = { message: null, errors: {} };

function FieldError({ id, message }: { id: string; message: string | undefined }) {
  return message ? (
    <p id={id} className="field-error">
      {message}
    </p>
  ) : null;
}

function invalid(message: string | undefined, id: string) {
  return message
    ? { 'aria-invalid': true as const, 'aria-describedby': id }
    : {};
}

export function DecisionForms({
  orgId,
  proposalId,
  suggestedQty,
  unit,
}: {
  orgId: string;
  proposalId: string;
  suggestedQty: number;
  unit: string;
}) {
  const [approveState, approve, approving] = useActionState(
    decideProposal.bind(null, orgId, proposalId, 'approve'),
    INITIAL,
  );
  const [rejectState, reject, rejecting] = useActionState(
    decideProposal.bind(null, orgId, proposalId, 'reject'),
    INITIAL,
  );
  const busy = approving || rejecting;
  const a = approveState.errors;
  const r = rejectState.errors;

  return (
    <div className="decision-forms">
      <form action={approve} aria-label="Approve proposal">
        <h3>Approve</h3>
        <p className="muted small">
          Raises a draft purchase order. It still needs to be submitted and approved like any other
          order.
        </p>
        <div className="inline-fields">
          <div>
            <label htmlFor="quantity">Quantity ({unit})</label>
            <input
              id="quantity"
              name="quantity"
              className="qty"
              inputMode="numeric"
              placeholder={String(suggestedQty)}
              {...invalid(a.quantity, 'quantity-error')}
            />
            <FieldError id="quantity-error" message={a.quantity} />
          </div>
          <div>
            <label htmlFor="expectedOn">Expected delivery</label>
            <input id="expectedOn" name="expectedOn" type="date" {...invalid(a.expectedOn, 'expectedOn-error')} />
            <FieldError id="expectedOn-error" message={a.expectedOn} />
          </div>
        </div>
        <label htmlFor="approve-reason">Comment (optional)</label>
        <textarea
          id="approve-reason"
          name="reason"
          rows={2}
          maxLength={500}
          {...invalid(a.reason, 'approve-reason-error')}
        />
        <FieldError id="approve-reason-error" message={a.reason} />
        <button type="submit" disabled={busy}>
          {approving ? 'Working…' : 'Approve and raise draft order'}
        </button>
        {approveState.message && (
          <p className="form-error" role="alert">
            {approveState.message}
          </p>
        )}
      </form>

      <form action={reject} aria-label="Reject proposal">
        <h3>Reject</h3>
        <label htmlFor="reject-reason">Reason (required)</label>
        <textarea
          id="reject-reason"
          name="reason"
          rows={3}
          maxLength={500}
          required
          {...invalid(r.reason, 'reject-reason-error')}
        />
        <FieldError id="reject-reason-error" message={r.reason} />
        <button type="submit" disabled={busy} className="danger">
          {rejecting ? 'Working…' : 'Reject proposal'}
        </button>
        {rejectState.message && (
          <p className="form-error" role="alert">
            {rejectState.message}
          </p>
        )}
      </form>
    </div>
  );
}

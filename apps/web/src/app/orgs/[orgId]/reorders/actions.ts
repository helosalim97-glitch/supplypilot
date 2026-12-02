'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { ApiRequestError, apiFetch } from '@/lib/api';
import { isUuid } from '@/lib/organizations';
import {
  buildDecisionPayload,
  mapDecisionErrors,
  type FieldErrors,
  type ReorderRunResult,
} from '@/lib/reorders';

export interface RunState {
  message: string | null;
  result: ReorderRunResult | null;
}

export interface DecisionState {
  message: string | null;
  errors: FieldErrors;
}

function orgPath(orgId: string): string {
  if (!isUuid(orgId)) throw new Error('Invalid organization reference');
  return `/v1/organizations/${orgId}/reorders`;
}

/** Asks the API (and through it the forecasting worker) for fresh proposals. */
export async function runReorderCheck(orgId: string, _state: RunState): Promise<RunState> {
  try {
    const { data } = await apiFetch<{ data: ReorderRunResult }>(`${orgPath(orgId)}/runs`, {
      method: 'POST',
      body: {},
    });
    revalidatePath(`/orgs/${orgId}/reorders`);
    return { message: null, result: data };
  } catch (error) {
    if (!(error instanceof ApiRequestError)) throw error;
    if (error.code === 'worker_unavailable') {
      return {
        message: 'The forecasting worker is not available right now, so nothing was changed. Try again later.',
        result: null,
      };
    }
    return { message: error.message, result: null };
  }
}

/** Approve (raises a draft purchase order) or reject a pending proposal. */
export async function decideProposal(
  orgId: string,
  proposalId: string,
  decision: 'approve' | 'reject',
  _state: DecisionState,
  form: FormData,
): Promise<DecisionState> {
  if (!isUuid(proposalId) || (decision !== 'approve' && decision !== 'reject')) {
    return { message: 'Reload the page and try again.', errors: {} };
  }
  const built = buildDecisionPayload(decision, form);
  if ('errors' in built) return { message: null, errors: built.errors };

  let purchaseOrderId: string | null = null;
  try {
    const { data } = await apiFetch<{
      data: { purchaseOrder: { id: string } | null };
    }>(`${orgPath(orgId)}/${proposalId}/decision`, { method: 'POST', body: built.payload });
    purchaseOrderId = data.purchaseOrder?.id ?? null;
  } catch (error) {
    if (!(error instanceof ApiRequestError)) throw error;
    if (error.status === 404) {
      return { message: 'This proposal no longer exists or you lost access to it.', errors: {} };
    }
    if (error.code === 'proposal_not_pending' || error.code === 'proposal_outdated') {
      return {
        message: `${error.message} Reload the page to see the current proposal.`,
        errors: {},
      };
    }
    const errors = mapDecisionErrors(error.details);
    return { message: errors.form ?? error.message, errors };
  }

  if (purchaseOrderId && isUuid(purchaseOrderId)) {
    redirect(`/orgs/${orgId}/purchase-orders/${purchaseOrderId}?notice=reorder`);
  }
  redirect(`/orgs/${orgId}/reorders/${proposalId}?notice=rejected`);
}

'use server';

import { redirect } from 'next/navigation';
import { ApiRequestError, apiFetch } from '@/lib/api';
import { isUuid } from '@/lib/organizations';
import type { ScenarioRun } from '@/lib/scenarios';

export interface RunScenarioState {
  message: string | null;
}

/**
 * Runs one version of a scenario. The API stores a new snapshot or, when
 * the same version over the same facts was already run, returns that one;
 * either way the user lands on the results.
 */
export async function runScenario(
  orgId: string,
  scenarioId: string,
  version: number,
  _state: RunScenarioState,
): Promise<RunScenarioState> {
  if (!isUuid(orgId) || !isUuid(scenarioId) || !Number.isInteger(version) || version < 1) {
    return { message: 'Reload the page and try again.' };
  }
  let runId: string;
  try {
    const { data } = await apiFetch<{ data: ScenarioRun }>(
      `/v1/organizations/${orgId}/scenarios/${scenarioId}/runs`,
      { method: 'POST', body: { version } },
    );
    runId = data.id;
  } catch (error) {
    if (!(error instanceof ApiRequestError)) throw error;
    if (error.code === 'worker_unavailable') {
      return { message: 'The forecasting worker is not available right now. Try again later.' };
    }
    if (error.status === 404) return { message: 'This scenario or version no longer exists.' };
    return { message: error.message };
  }
  if (!isUuid(runId)) return { message: 'Unexpected answer from the API.' };
  redirect(`/orgs/${orgId}/scenarios/${scenarioId}/runs/${runId}`);
}

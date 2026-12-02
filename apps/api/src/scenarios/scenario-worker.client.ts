import { Logger } from '@nestjs/common';
import { loadWorkerClientConfig, type WorkerClientConfig } from '../config';
import type { ReorderRunSettings } from '../reorders/reorders.models';
import { WorkerUnavailableError } from '../reorders/reorder-worker.client';
import type { ScenarioAdjustments, WorkerSimulation } from './scenarios.models';
import { InvalidSimulationError, parseWorkerSimulation } from './scenarios.validation';

export interface SimulationRequest {
  adjustments: ScenarioAdjustments;
  settings: ReorderRunSettings;
  asOf: string | null;
}

/** Where scenario runs get their numbers from; replaced by a fake in tests. */
export abstract class ScenarioSimulator {
  abstract simulate(organizationId: string, request: SimulationRequest): Promise<WorkerSimulation>;
}

/**
 * Calls the forecasting worker's `POST /v1/organizations/:orgId/scenario-simulations`
 * with the shared service token. Same failure handling as reorder runs:
 * anything but a usable answer is a `WorkerUnavailableError` (→ 503), logged
 * without the token or the response body.
 */
export class HttpScenarioSimulator extends ScenarioSimulator {
  private readonly logger = new Logger('ScenarioWorkerClient');

  constructor(
    private readonly config: WorkerClientConfig = loadWorkerClientConfig(),
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    super();
  }

  async simulate(organizationId: string, request: SimulationRequest): Promise<WorkerSimulation> {
    const { url, serviceToken, timeoutMs } = this.config;
    if (!url || !serviceToken) {
      throw new WorkerUnavailableError('Scenario runs are not configured (WORKER_URL, WORKER_SERVICE_TOKEN)');
    }
    const body = {
      ...request.settings,
      ...(request.asOf ? { asOf: request.asOf } : {}),
      adjustments: request.adjustments,
    };
    let response: Response;
    try {
      response = await this.fetchFn(`${url}/v1/organizations/${organizationId}/scenario-simulations`, {
        method: 'POST',
        headers: { authorization: `Bearer ${serviceToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      this.logger.warn(`worker request failed: ${(error as Error).name}`);
      throw new WorkerUnavailableError('The forecasting worker could not be reached');
    }
    if (!response.ok) {
      this.logger.warn(`worker answered ${response.status}`);
      throw new WorkerUnavailableError(`The forecasting worker answered ${response.status}`);
    }
    try {
      return parseWorkerSimulation(await response.json(), organizationId);
    } catch (error) {
      const detail = error instanceof InvalidSimulationError ? error.message : 'invalid JSON';
      this.logger.warn(detail);
      throw new WorkerUnavailableError('The forecasting worker gave an unusable answer');
    }
  }
}

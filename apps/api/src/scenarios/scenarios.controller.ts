import { Body, Controller, Get, HttpStatus, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { Auth, type AuthContext } from '../auth/auth.context';
import { RequireRole } from '../auth/require-role.decorator';
import { TenantGuard } from '../auth/tenant.guard';
import { isUuid } from '../catalog/catalog.validation';
import { ApiError } from '../http/api-error';
import { WorkerUnavailableError } from '../reorders/reorder-worker.client';
import { ScenarioSimulator } from './scenario-worker.client';
import type {
  DemandScenario,
  DemandScenarioDetail,
  ScenarioRun,
  ScenarioRunListItem,
} from './scenarios.models';
import { ScenarioNameTakenError, ScenariosRepository, StaleScenarioVersionError } from './scenarios.repository';
import { parseCreateScenario, parseNewVersion, parsePage, parseRunScenario } from './scenarios.validation';

const notFound = (what = 'Scenario'): ApiError => new ApiError(HttpStatus.NOT_FOUND, 'not_found', `${what} not found`);

type Page = { limit: number; offset: number; hasMore: boolean };

/**
 * Demand scenario sandbox, scoped to the organization in the path. Any
 * member can read scenarios and their snapshots; managers and above create
 * them, add versions and run them. Running a scenario never creates
 * proposals or orders: it only stores a baseline-vs-scenario snapshot.
 */
@Controller('v1/organizations/:orgId/scenarios')
@UseGuards(TenantGuard)
export class ScenariosController {
  constructor(
    private readonly scenarios: ScenariosRepository,
    private readonly simulator: ScenarioSimulator,
  ) {}

  /** Most recently changed first. */
  @Get()
  @RequireRole('viewer')
  async list(@Auth() auth: AuthContext, @Query() query: unknown): Promise<{ data: DemandScenario[]; page: Page }> {
    const page = parsePage(query);
    const { scenarios, hasMore } = await this.scenarios.list(orgOf(auth), page.limit, page.offset);
    return { data: scenarios, page: { ...page, hasMore } };
  }

  /** `{ name, description?, adjustments, settings?, note? }` → the scenario at version 1. */
  @Post()
  @RequireRole('manager')
  async create(@Auth() auth: AuthContext, @Body() body: unknown): Promise<{ data: DemandScenarioDetail }> {
    const input = parseCreateScenario(body);
    try {
      return { data: await this.scenarios.create(orgOf(auth), auth.userId, input) };
    } catch (error) {
      if (error instanceof ScenarioNameTakenError) {
        throw new ApiError(HttpStatus.CONFLICT, 'scenario_name_taken', error.message);
      }
      throw error;
    }
  }

  /** The scenario with every version, newest first. */
  @Get(':id')
  @RequireRole('viewer')
  async get(@Auth() auth: AuthContext, @Param('id') id: string): Promise<{ data: DemandScenarioDetail }> {
    const scenario = isUuid(id) ? await this.scenarios.find(orgOf(auth), id) : null;
    if (!scenario) throw notFound();
    return { data: scenario };
  }

  /**
   * `{ baseVersion, adjustments, settings?, note? }` adds the next version.
   * `409 stale_version` when `baseVersion` is no longer the latest.
   */
  @Post(':id/versions')
  @RequireRole('manager')
  async addVersion(
    @Auth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<{ data: DemandScenarioDetail }> {
    if (!isUuid(id)) throw notFound();
    const input = parseNewVersion(body);
    try {
      const scenario = await this.scenarios.addVersion(orgOf(auth), id, auth.userId, input);
      if (!scenario) throw notFound();
      return { data: scenario };
    } catch (error) {
      if (error instanceof StaleScenarioVersionError) {
        throw new ApiError(HttpStatus.CONFLICT, 'stale_version', error.message);
      }
      throw error;
    }
  }

  /**
   * `{ version?, asOf? }` runs a version (default: latest) through the
   * worker and stores the snapshot: 201 for a new snapshot, 200 with
   * `Idempotent-Replayed: true` when the same version over the same facts
   * was already stored. `503 worker_unavailable` stores nothing.
   */
  @Post(':id/runs')
  @RequireRole('manager')
  async run(
    @Auth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ data: ScenarioRun }> {
    if (!isUuid(id)) throw notFound();
    const input = parseRunScenario(body);
    const scenario = await this.scenarios.find(orgOf(auth), id);
    if (!scenario) throw notFound();
    const versionNumber = input.version ?? scenario.latestVersion;
    const version = scenario.versions.find((v) => v.version === versionNumber);
    if (!version) throw notFound('Scenario version');

    let simulation;
    try {
      simulation = await this.simulator.simulate(orgOf(auth), {
        adjustments: version.adjustments,
        settings: version.settings,
        asOf: input.asOf,
      });
    } catch (error) {
      if (error instanceof WorkerUnavailableError) {
        throw new ApiError(HttpStatus.SERVICE_UNAVAILABLE, 'worker_unavailable', error.message);
      }
      throw error;
    }
    const { run, replayed } = await this.scenarios.saveRun(orgOf(auth), id, versionNumber, auth.userId, simulation);
    res.status(replayed ? HttpStatus.OK : HttpStatus.CREATED);
    if (replayed) res.setHeader('Idempotent-Replayed', 'true');
    return { data: run };
  }

  /** Snapshots of every version, newest first, without the per-pair detail. */
  @Get(':id/runs')
  @RequireRole('viewer')
  async listRuns(
    @Auth() auth: AuthContext,
    @Param('id') id: string,
    @Query() query: unknown,
  ): Promise<{ data: ScenarioRunListItem[]; page: Page }> {
    if (!isUuid(id)) throw notFound();
    const page = parsePage(query);
    if (!(await this.scenarios.find(orgOf(auth), id))) throw notFound();
    const { runs, hasMore } = await this.scenarios.listRuns(orgOf(auth), id, page.limit, page.offset);
    return { data: runs, page: { ...page, hasMore } };
  }

  @Get(':id/runs/:runId')
  @RequireRole('viewer')
  async getRun(
    @Auth() auth: AuthContext,
    @Param('id') id: string,
    @Param('runId') runId: string,
  ): Promise<{ data: ScenarioRun }> {
    const run = isUuid(id) && isUuid(runId) ? await this.scenarios.findRun(orgOf(auth), id, runId) : null;
    if (!run) throw notFound('Scenario run');
    return { data: run };
  }
}

/** TenantGuard sets the organization on every `@RequireRole` route. */
function orgOf(auth: AuthContext): string {
  return auth.organizationId as string;
}

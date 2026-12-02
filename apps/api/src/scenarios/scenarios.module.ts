import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { loadWorkerClientConfig } from '../config';
import { HttpScenarioSimulator, ScenarioSimulator } from './scenario-worker.client';
import { ScenariosController } from './scenarios.controller';
import { ScenariosRepository } from './scenarios.repository';

@Module({
  imports: [AuthModule],
  controllers: [ScenariosController],
  providers: [
    ScenariosRepository,
    { provide: ScenarioSimulator, useFactory: () => new HttpScenarioSimulator(loadWorkerClientConfig()) },
  ],
})
export class ScenariosModule {}

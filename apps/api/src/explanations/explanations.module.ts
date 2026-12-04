import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { loadExplanationConfig } from '../config';
import { ReordersModule } from '../reorders/reorders.module';
import { DisabledExplanationModel, ExplanationModel, MockExplanationModel } from './explanation-model';
import { ExplanationsController } from './explanations.controller';
import { ExplanationsRepository } from './explanations.repository';
import { EXPLANATION_CLOCK, EXPLANATION_CONFIG, ExplanationsService } from './explanations.service';

@Module({
  imports: [AuthModule, ReordersModule],
  controllers: [ExplanationsController],
  providers: [
    ExplanationsRepository,
    ExplanationsService,
    { provide: EXPLANATION_CONFIG, useFactory: () => loadExplanationConfig() },
    { provide: EXPLANATION_CLOCK, useValue: () => new Date() },
    {
      provide: ExplanationModel,
      inject: [EXPLANATION_CONFIG],
      useFactory: (config: ReturnType<typeof loadExplanationConfig>) =>
        config.model === 'mock' ? new MockExplanationModel() : new DisabledExplanationModel(),
    },
  ],
})
export class ExplanationsModule {}

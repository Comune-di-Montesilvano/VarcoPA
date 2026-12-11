import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { DatasetVersionsService } from '../dataset-versions.service.js';
import { ScuolePublicController } from './scuole.public.controller.js';
import { ScuoleQueryService } from './scuole.query.js';

/** Endpoint pubblico del dataset scuole; DataSource dal SharedModule globale. */
@Module({
  controllers: [ScuolePublicController],
  providers: [
    {
      provide: DatasetVersionsService,
      inject: [DataSource],
      useFactory: (ds: DataSource) => new DatasetVersionsService(ds),
    },
    {
      provide: ScuoleQueryService,
      inject: [DataSource, DatasetVersionsService],
      useFactory: (ds: DataSource, versions: DatasetVersionsService) => new ScuoleQueryService(ds, versions),
    },
  ],
})
export class ScuolePublicModule {}

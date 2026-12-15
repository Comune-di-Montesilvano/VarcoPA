import { AppSetting } from '../settings/app-setting.entity.js';
import { InitialSchema1800000000000 } from './migrations/1800000000000-InitialSchema.js';
import { SeedScuoleSource1800000000001 } from './migrations/1800000000001-SeedScuoleSource.js';
import { AdminSessionsIdle1800000000002 } from './migrations/1800000000002-AdminSessionsIdle.js';
import { ObservationKindsAdmin1800000000003 } from './migrations/1800000000003-ObservationKindsAdmin.js';
import { DatasetContentHash1800000000004 } from './migrations/1800000000004-DatasetContentHash.js';
import { ScuoleSparqlSource1800000000005 } from './migrations/1800000000005-ScuoleSparqlSource.js';

// Fonte unica di entity e migration (runtime, CLI TypeORM, test).
// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
export const ENTITIES: Function[] = [AppSetting];

// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
export const MIGRATIONS: Function[] = [
  InitialSchema1800000000000,
  SeedScuoleSource1800000000001,
  AdminSessionsIdle1800000000002,
  ObservationKindsAdmin1800000000003,
  DatasetContentHash1800000000004,
  ScuoleSparqlSource1800000000005,
];

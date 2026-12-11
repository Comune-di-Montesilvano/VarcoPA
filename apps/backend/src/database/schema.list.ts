import { AppSetting } from '../settings/app-setting.entity.js';
import { InitialSchema1800000000000 } from './migrations/1800000000000-InitialSchema.js';

// Fonte unica di entity e migration (runtime, CLI TypeORM, test).
// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
export const ENTITIES: Function[] = [AppSetting];

// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
export const MIGRATIONS: Function[] = [InitialSchema1800000000000];

import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { ENTITIES, MIGRATIONS } from './schema.list.js';

// DataSource per la CLI TypeORM. synchronize e' sempre false.
export default new DataSource({
  type: 'postgres',
  url: process.env['DATABASE_URL'],
  entities: ENTITIES,
  migrations: MIGRATIONS,
  synchronize: false,
});

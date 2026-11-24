import { DataSource } from 'typeorm';
import { join } from 'path';
import * as dotenv from 'dotenv';
import { sslBaseDatos } from './config/db-ssl.config';

dotenv.config();

const ssl = sslBaseDatos(process.env.STAGE === 'prod');

/**
 * DataSource que usa el CLI de TypeORM (migration:generate / run / revert).
 * La aplicacion sigue configurandose en app.module; esto existe solo para las
 * migraciones, que necesitan una conexion fuera del contexto de Nest.
 */
export const AppDataSource = new DataSource({
  type: 'postgres',
  host: process.env.DB_HOST,
  port: +process.env.DB_PORT,
  database: process.env.DB_NAME,
  username: process.env.DB_USERNAME,
  password: process.env.DB_PASSWORD,
  ssl,
  extra: {
    ssl: ssl || null,
  },
  entities: [join(__dirname, '**/*.entity{.ts,.js}')],
  migrations: [join(__dirname, 'migrations/*{.ts,.js}')],
});

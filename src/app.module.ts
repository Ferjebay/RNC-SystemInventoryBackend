import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CommonModule } from './common/common.module';
import { ServeStaticModule } from '@nestjs/serve-static';
import { join } from 'path';
import { sslBaseDatos } from './config/db-ssl.config';
import { AuthModule } from './auth/auth.module';
import { MessagesWsModule } from './messages-ws/messages-ws.module';
import { ProductsModule } from './products/products.module';
import { CategoriesModule } from './categories/categories.module';
import { CompaniesModule } from './companies/companies.module';
import { ProvidersModule } from './providers/providers.module';
import { CustomersModule } from './customers/customers.module';
import { BuysModule } from './buys/buys.module';
import { InvoicesModule } from './invoices/invoices.module';
import { FacturasModule } from './comprobantes-electronicos/facturas/facturas.module';
import { SucursalModule } from './sucursal/sucursal.module';
import { EmailModule } from './email/email.module';
import { CloudApiModule } from './cloud-api/cloud-api.module';
import { IngresosEgresosModule } from './ingresos-egresos/ingresos-egresos.module';
import { ScheduleModule } from '@nestjs/schedule';
import { RolesAndPermisosModule } from './roles-and-permisos/roles-and-permisos.module';
import { ProformaModule } from './proforma/proforma.module';
import { DashboardModule } from './dashboard/dashboard.module';

@Module({
  imports: [
    ConfigModule.forRoot(),

    TypeOrmModule.forRoot({
      ssl: sslBaseDatos(process.env.STAGE == 'prod'),
      extra: {
        ssl: sslBaseDatos(process.env.STAGE == 'prod') || null
      },
      type: 'postgres',
      host: process.env.DB_HOST,
      port: +process.env.DB_PORT,
      database: process.env.DB_NAME,
      username: process.env.DB_USERNAME,
      password: process.env.DB_PASSWORD,
      autoLoadEntities: true,
      // El esquema se versiona con migraciones (src/migrations, ver
      // src/data-source.ts). Con synchronize en true TypeORM alteraba la base
      // en cada arranque segun las entidades, sin dejar rastro de que cambio.
      synchronize: false
    }),

    ServeStaticModule.forRoot({
      rootPath: join(__dirname,'..','public'),
    }),

    ScheduleModule.forRoot(),

    CommonModule,
    AuthModule,
    MessagesWsModule,
    ProductsModule,
    CategoriesModule,
    CompaniesModule,
    ProvidersModule,
    CustomersModule,
    BuysModule,
    InvoicesModule,
    FacturasModule,
    SucursalModule,
    EmailModule,
    CloudApiModule,
    IngresosEgresosModule,
    RolesAndPermisosModule,
    ProformaModule,
    DashboardModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}

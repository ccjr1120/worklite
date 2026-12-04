import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { ApiRequestLogsService } from './modules/api-request-logs/api-request-logs.service';

async function bootstrap() {
  const port = Number(process.env.API_PORT ?? 23391);
  const host = process.env.API_HOST?.trim() || '127.0.0.1';
  process.env.WORKLITE_API_URL = `http://127.0.0.1:${port}/api`;
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });
  app.useBodyParser('json', { limit: Infinity });
  app.useBodyParser('urlencoded', { extended: true, limit: Infinity });
  app.enableShutdownHooks();
  app.use(app.get(ApiRequestLogsService).middleware());
  app.setGlobalPrefix('api');

  await app.listen(port, host);
  Logger.log('WorkLite API listening on', 'Bootstrap');
  process.stdout.write(`${await app.getUrl()}\n`);
}

void bootstrap();

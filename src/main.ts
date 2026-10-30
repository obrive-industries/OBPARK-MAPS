import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { AppModule } from './app.module';
import { assertProductionConfig, corsOrigin } from './cors.config';

async function bootstrap() {
  assertProductionConfig();

  const app = await NestFactory.create(AppModule);
  const logger = new Logger('RealTimeMapsBootstrap');

  app.enableCors({
    origin: corsOrigin,
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Accept', 'Authorization', 'X-Requested-With'],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  const server = app.getHttpServer();
  server.on('connection', (socket: { setNoDelay: (enabled: boolean) => void }) => {
    socket.setNoDelay(true);
  });

  const port = Number(process.env.PORT || 3002);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }

  await app.listen(port, '0.0.0.0');
  logger.log(`OBPARK Maps service listening on port ${port}`);
}

bootstrap().catch((error: unknown) => {
  const logger = new Logger('RealTimeMapsBootstrap');
  logger.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

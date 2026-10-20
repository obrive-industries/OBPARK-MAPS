import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const logger = new Logger('RealTimeMapsBootstrap');

  // Enable CORS for mobile apps, web dashboard, and socket clients
  app.enableCors({
    origin: '*',
    credentials: true,
  });

  // Enable request validation
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: false,
    }),
  );

  const port = process.env.PORT || 3002;
  await app.listen(port);
  logger.log(`🚀 Real-Time Maps & Location Microservice is running on: http://localhost:${port}`);
  logger.log(`📡 WebSocket Gateway ready on ws://localhost:${port}`);
}

bootstrap();

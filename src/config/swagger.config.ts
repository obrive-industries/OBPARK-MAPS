import { INestApplication } from "@nestjs/common";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";

export function setupSwagger(app: INestApplication) {
  const config = new DocumentBuilder()
    .setTitle("OBPARK Maps & Location Service")
    .setDescription(
      "Real-Time Location Ingestion, Driver Dispatch, and Tracking Microservice API",
    )
    .setVersion("1.0")
    .addApiKey(
      {
        type: "apiKey",
        name: "authorization",
        in: "header",
        description:
          "Internal Service API Key. Enter: Bearer <MAPS_INTERNAL_API_KEY>",
      },
      "internal-api-key",
    )
    .build();

  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup("api", app, document);
}

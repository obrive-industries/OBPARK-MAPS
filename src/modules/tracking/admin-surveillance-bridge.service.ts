import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

@Injectable()
export class AdminSurveillanceBridgeService {
  private readonly logger = new Logger(AdminSurveillanceBridgeService.name);

  constructor(private readonly config: ConfigService) {}

  async publishLocation(location: {
    crewId: string;
    latitude: number;
    longitude: number;
    heading?: number;
    timestamp?: string;
  }): Promise<void> {
    const apiKey = this.config.get<string>("MAPS_INTERNAL_API_KEY");
    const coreApiUrl = this.config
      .get<string>("CORE_API_BASE_URL")
      ?.replace(/\/+$/, "");
    if (!apiKey || apiKey.length < 32 || !coreApiUrl) return;

    try {
      const response = await fetch(
        `${coreApiUrl}/internal/maps/crew-location`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            crewId: location.crewId,
            latitude: location.latitude,
            longitude: location.longitude,
            ...(location.heading === undefined
              ? {}
              : { heading: location.heading }),
            ...(location.timestamp ? { timestamp: location.timestamp } : {}),
          }),
          redirect: "error",
          signal: AbortSignal.timeout(1500),
        },
      );
      if (!response.ok) {
        this.logger.warn(
          `Core telemetry bridge returned HTTP ${response.status}.`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `Core telemetry bridge unavailable: ${error instanceof Error ? error.name : "request_error"}`,
      );
    }
  }
}

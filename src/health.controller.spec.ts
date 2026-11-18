import { ServiceUnavailableException } from "@nestjs/common";
import { HealthController } from "./health.controller";
import { RedisService } from "./redis/redis.service";

describe("HealthController (Maps)", () => {
  let controller: HealthController;
  let mockRedisClient: { ping: jest.Mock };
  let mockRedisService: Partial<RedisService>;

  beforeEach(() => {
    mockRedisClient = { ping: jest.fn() };
    mockRedisService = {
      getClient: jest.fn().mockReturnValue(mockRedisClient),
    };
    controller = new HealthController(mockRedisService as RedisService);
  });

  describe("GET /health/live", () => {
    it("returns status ok", () => {
      expect(controller.live()).toEqual({ status: "ok" });
    });

    it("returns status ok for live() even if Redis is unreachable", () => {
      mockRedisClient.ping.mockRejectedValue(new Error("ECONNREFUSED"));
      expect(controller.live()).toEqual({ status: "ok" });
    });
  });

  describe("GET /health/ready", () => {
    it("returns 200 ok when Redis is responding", async () => {
      mockRedisClient.ping.mockResolvedValue("PONG");

      const res = await controller.ready();

      expect(res.status).toBe("ok");
      expect(res.dependencies.redis).toBe("ok");
      expect(res.dependencies.memory).toBe("ok");
      expect(typeof res.system?.uptimeSeconds).toBe("number");
      expect(typeof res.system?.heapUsedMb).toBe("number");
    });

    it("throws 503 ServiceUnavailableException when Redis ping fails", async () => {
      mockRedisClient.ping.mockRejectedValue(new Error("ECONNREFUSED"));

      let thrown: unknown;
      try {
        await controller.ready();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ServiceUnavailableException);
      expect((thrown as ServiceUnavailableException).getResponse()).toEqual({
        status: "error",
        dependencies: { redis: "unavailable", memory: "ok" },
      });
    });

    it("throws 503 with Redis healthy when memory exceeds saturation limits", async () => {
      mockRedisClient.ping.mockResolvedValue("PONG");
      const memSpy = jest.spyOn(process, "memoryUsage").mockReturnValue({
        heapUsed: 600 * 1024 * 1024,
        heapTotal: 610 * 1024 * 1024, // > 95% and > 512MB
        rss: 700 * 1024 * 1024,
        external: 0,
        arrayBuffers: 0,
      });

      let thrown: unknown;
      try {
        await controller.ready();
      } catch (error) {
        thrown = error;
      } finally {
        memSpy.mockRestore();
      }

      expect(thrown).toBeInstanceOf(ServiceUnavailableException);
      expect((thrown as ServiceUnavailableException).getResponse()).toEqual({
        status: "error",
        dependencies: { redis: "ok", memory: "exhausted" },
      });
    });
  });
});

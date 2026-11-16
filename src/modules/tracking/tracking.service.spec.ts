import { WsException } from "@nestjs/websockets";
import { ConfigService } from "@nestjs/config";
import axios from "axios";
import * as jwt from "jsonwebtoken";
import { TrackingService } from "./tracking.service";
import { RedisService } from "../../redis/redis.service";
import { Socket } from "socket.io";

jest.mock("axios", () => ({
  __esModule: true,
  default: {
    get: jest.fn(),
    isAxiosError: jest.fn(() => false),
  },
}));

describe("TrackingService security", () => {
  let service: TrackingService;
  let configService: { get: jest.Mock };
  let redisClientMock: {
    set: jest.Mock;
    get: jest.Mock;
    del: jest.Mock;
  };
  let redisService: { getClient: jest.Mock };

  const token = "signed-access-token";
  const makeSocket = (role = "CUSTOMER"): Socket =>
    ({
      id: "socket-1",
      handshake: {
        auth: { token },
        headers: {},
      },
      data: { userId: "user-123", role, accessToken: token },
      rooms: new Set<string>(),
      join: jest.fn(),
      leave: jest.fn(),
    }) as unknown as Socket;

  beforeEach(() => {
    jest.clearAllMocks();
    configService = {
      get: jest.fn((key: string) => {
        if (key === "CORE_API_BASE_URL") return "http://localhost:4000";
        if (key === "JWT_ACCESS_SECRET")
          return "maps-test-secret-012345678901234567890";
        if (key === "CORE_API_TIMEOUT_MS") return "1000";
        return undefined;
      }),
    };
    redisClientMock = {
      set: jest.fn().mockResolvedValue("OK"),
      get: jest.fn().mockResolvedValue(null),
      del: jest.fn().mockResolvedValue(1),
    };
    redisService = {
      getClient: jest.fn().mockReturnValue(redisClientMock),
    };
    service = new TrackingService(
      configService as unknown as ConfigService,
      redisService as unknown as RedisService,
    );
  });

  describe("Active Job Redis State Bridge", () => {
    it("bindActiveJob stores crew active job with 24-hour TTL (86400s)", async () => {
      await service.bindActiveJob(
        "crew_101",
        "a1b2c3d4-e5f6-4a1b-8c2d-1234567890ab",
      );
      expect(redisClientMock.set).toHaveBeenCalledWith(
        "crew:active_job:crew_101",
        "a1b2c3d4-e5f6-4a1b-8c2d-1234567890ab",
        "EX",
        86400,
      );
    });

    it("getActiveJobForCrew retrieves active job ID from Redis", async () => {
      redisClientMock.get.mockResolvedValueOnce(
        "a1b2c3d4-e5f6-4a1b-8c2d-1234567890ab",
      );
      const jobId = await service.getActiveJobForCrew("crew_101");
      expect(redisClientMock.get).toHaveBeenCalledWith(
        "crew:active_job:crew_101",
      );
      expect(jobId).toBe("a1b2c3d4-e5f6-4a1b-8c2d-1234567890ab");
    });

    it("getActiveJobForCrew returns null when crew has no active job", async () => {
      redisClientMock.get.mockResolvedValueOnce(null);
      const jobId = await service.getActiveJobForCrew("crew_idle");
      expect(jobId).toBeNull();
    });

    it("releaseActiveJob removes active job key from Redis", async () => {
      await service.releaseActiveJob("crew_101");
      expect(redisClientMock.del).toHaveBeenCalledWith(
        "crew:active_job:crew_101",
      );
    });
  });

  it("accepts only backend HS256 access tokens with supported roles and stores the caller token", async () => {
    const signedToken = jwt.sign(
      { sub: "user-123", role: "CUSTOMER" },
      "maps-test-secret-012345678901234567890",
      { algorithm: "HS256", expiresIn: "1h" },
    );
    const client = makeSocket();
    client.handshake.auth.token = signedToken;
    const accepted = await service.authenticate(client);

    expect(accepted).toBe(true);
    expect(client.data.userId).toBe("user-123");
    expect(client.data.role).toBe("CUSTOMER");
    expect(client.data.accessToken).toBe(signedToken);
  });

  it("rejects internal simulator tokens from the customer tracking namespace", async () => {
    const internalToken = jwt.sign(
      { sub: "simulator", role: "internal" },
      "maps-test-secret-012345678901234567890",
      { algorithm: "HS256", expiresIn: "1h" },
    );
    const client = makeSocket("INTERNAL");
    client.handshake.auth.token = internalToken;
    expect(await service.authenticate(client)).toBe(false);
  });

  it("rejects refresh tokens and malformed role claims", async () => {
    const refreshToken = jwt.sign(
      { sub: "user-123", role: "CUSTOMER", token_use: "refresh" },
      "maps-test-secret-012345678901234567890",
      { algorithm: "HS256", expiresIn: "1h" },
    );
    const client = makeSocket();
    client.handshake.auth.token = refreshToken;
    expect(await service.authenticate(client)).toBe(false);
  });

  it("authorizes a booking only when the core API returns the exact requested booking", async () => {
    (axios.get as jest.Mock).mockResolvedValue({
      status: 200,
      data: {
        success: true,
        data: { id: "123e4567-e89b-42d3-a456-426614174000" },
      },
    });
    const client = makeSocket();

    expect(
      await service.canAccessJob(
        client,
        "123e4567-e89b-42d3-a456-426614174000",
      ),
    ).toBe(true);
    expect(axios.get).toHaveBeenCalledWith(
      "http://localhost:4000/bookings/123e4567-e89b-42d3-a456-426614174000",
      expect.objectContaining({
        headers: { Authorization: `Bearer ${token}` },
        timeout: 1000,
        maxRedirects: 0,
      }),
    );
  });

  it("fails closed when the core API denies booking access", async () => {
    (axios.get as jest.Mock).mockResolvedValue({
      status: 403,
      data: { message: "Forbidden" },
    });

    expect(
      await service.canAccessJob(
        makeSocket(),
        "123e4567-e89b-42d3-a456-426614174000",
      ),
    ).toBe(false);
  });

  it("fails closed when the core API response is for a different booking", async () => {
    (axios.get as jest.Mock).mockResolvedValue({
      status: 200,
      data: {
        success: true,
        data: { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
      },
    });

    expect(
      await service.canAccessJob(
        makeSocket(),
        "123e4567-e89b-42d3-a456-426614174000",
      ),
    ).toBe(false);
  });

  it("requires assigned crew role before forwarding a location event", async () => {
    const client = makeSocket("CUSTOMER");

    expect(
      await service.canAccessJob(
        client,
        "123e4567-e89b-42d3-a456-426614174000",
        true,
      ),
    ).toBe(false);
    expect(axios.get).not.toHaveBeenCalled();
  });

  it("fails closed when the core API URL is not configured", async () => {
    configService.get.mockReturnValue(undefined);

    expect(
      await service.canAccessJob(
        makeSocket(),
        "123e4567-e89b-42d3-a456-426614174000",
      ),
    ).toBe(false);
    expect(axios.get).not.toHaveBeenCalled();
  });

  it("does not join a room when booking ownership cannot be confirmed", async () => {
    (axios.get as jest.Mock).mockResolvedValue({
      status: 404,
      data: { success: false },
    });
    const client = makeSocket();

    await expect(
      service.joinJob(client, {
        jobId: "123e4567-e89b-42d3-a456-426614174000",
      }),
    ).rejects.toBeInstanceOf(WsException);
    expect(client.join).not.toHaveBeenCalled();
  });
});

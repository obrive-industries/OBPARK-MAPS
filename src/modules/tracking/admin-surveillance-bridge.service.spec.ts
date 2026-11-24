import { ConfigService } from "@nestjs/config";
import { AdminSurveillanceBridgeService } from "./admin-surveillance-bridge.service";

describe("AdminSurveillanceBridgeService", () => {
  const key = "test-maps-key-that-is-at-least-thirty-two-characters";
  let fetchSpy: jest.SpyInstance;

  afterEach(() => fetchSpy?.mockRestore());

  it("posts validated location telemetry to the backend with the internal key", async () => {
    fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({
      ok: true,
      status: 202,
    } as Response);
    const config = {
      get: (name: string) =>
        name === "MAPS_INTERNAL_API_KEY"
          ? key
          : name === "CORE_API_BASE_URL"
            ? "http://localhost:4000/"
            : undefined,
    } as ConfigService;
    const service = new AdminSurveillanceBridgeService(config);

    await service.publishLocation({
      crewId: "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
      latitude: 28.5,
      longitude: 77.3,
      heading: 90,
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      "http://localhost:4000/internal/maps/crew-location",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: `Bearer ${key}` }),
      }),
    );
    const [, options] = fetchSpy.mock.calls[0];
    expect(JSON.parse(options.body)).toEqual({
      crewId: "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
      latitude: 28.5,
      longitude: 77.3,
      heading: 90,
    });
  });

  it("does not attempt a bridge call when the server credential is missing", async () => {
    fetchSpy = jest.spyOn(global, "fetch");
    const service = new AdminSurveillanceBridgeService({
      get: () => undefined,
    } as unknown as ConfigService);
    await service.publishLocation({
      crewId: "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
      latitude: 28.5,
      longitude: 77.3,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

import { NotFoundException } from "@nestjs/common";
import { SimulatorController } from "./simulator.controller";

describe("SimulatorController", () => {
  let controller: SimulatorController;

  beforeEach(() => {
    controller = new SimulatorController();
  });

  describe("Development mode", () => {
    const originalEnv = process.env.NODE_ENV;

    beforeEach(() => {
      process.env.NODE_ENV = "development";
    });

    afterEach(() => {
      process.env.NODE_ENV = originalEnv;
    });

    it("redirects root to /simulator.html with 302 in development", () => {
      const res: any = { redirect: jest.fn() };
      controller.redirectToSimulator(res);
      expect(res.redirect).toHaveBeenCalledWith(302, "/simulator.html");
    });

    it("serves simulator.html file in development", () => {
      const res: any = { sendFile: jest.fn() };
      controller.serveSimulator(res);
      expect(res.sendFile).toHaveBeenCalledWith(
        expect.stringContaining("simulator.html"),
      );
    });
  });

  describe("Production mode", () => {
    const originalEnv = process.env.NODE_ENV;

    beforeEach(() => {
      process.env.NODE_ENV = "production";
    });

    afterEach(() => {
      process.env.NODE_ENV = originalEnv;
    });

    it("throws 404 NotFoundException for root redirect in production", () => {
      const res: any = { redirect: jest.fn() };
      expect(() => controller.redirectToSimulator(res)).toThrow(
        NotFoundException,
      );
      expect(res.redirect).not.toHaveBeenCalled();
    });

    it("throws 404 NotFoundException for simulator.html in production", () => {
      const res: any = { sendFile: jest.fn() };
      expect(() => controller.serveSimulator(res)).toThrow(NotFoundException);
      expect(res.sendFile).not.toHaveBeenCalled();
    });
  });
});

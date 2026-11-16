import { Controller, Get, NotFoundException, Res } from "@nestjs/common";
import { Response } from "express";
import { join } from "node:path";

@Controller()
export class SimulatorController {
  @Get()
  redirectToSimulator(@Res() response: Response): void {
    if (process.env.NODE_ENV === "production") {
      throw new NotFoundException();
    }
    response.redirect(302, "/simulator.html");
  }

  @Get("simulator.html")
  serveSimulator(@Res() response: Response): void {
    if (process.env.NODE_ENV === "production") {
      throw new NotFoundException();
    }
    response.sendFile(join(__dirname, "..", "simulator.html"));
  }
}

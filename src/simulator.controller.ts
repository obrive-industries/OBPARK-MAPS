import { Controller, Get, NotFoundException, Res } from "@nestjs/common";
import { Response } from "express";
import { existsSync } from "node:fs";
import { join } from "node:path";

@Controller()
export class SimulatorController {
  @Get()
  redirectToSimulator(@Res() response: Response): void {
    if (
      process.env.NODE_ENV === "production" &&
      process.env.ENABLE_SIMULATOR !== "true"
    ) {
      throw new NotFoundException();
    }
    response.redirect(302, "/simulator.html");
  }

  @Get("simulator.html")
  serveSimulator(@Res() response: Response): void {
    if (
      process.env.NODE_ENV === "production" &&
      process.env.ENABLE_SIMULATOR !== "true"
    ) {
      throw new NotFoundException();
    }

    const pathsToTry = [
      join(process.cwd(), "simulator.html"),
      join(__dirname, "..", "simulator.html"),
    ];

    const file = pathsToTry.find((p) => existsSync(p)) || pathsToTry[0];
    response.sendFile(file);
  }
}

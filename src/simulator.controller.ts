import { Controller, Get, Redirect, Res } from '@nestjs/common';
import { Response } from 'express';
import { join } from 'node:path';

@Controller()
export class SimulatorController {
  @Get()
  @Redirect('/simulator.html', 302)
  redirectToSimulator() {}

  @Get('simulator.html')
  serveSimulator(@Res() response: Response): void {
    response.sendFile(join(__dirname, '..', 'simulator.html'));
  }
}

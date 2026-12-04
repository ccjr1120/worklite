import { Controller, Get, Module } from '@nestjs/common';

@Controller('upgrades')
class RuntimeController {
  @Get('runtime')
  runtime() {
    return {
      version: process.env.WORKLITE_VERSION ?? null,
      releaseHash: process.env.WORKLITE_RELEASE_HASH ?? null,
      wrapperPid: Number(process.env.WORKLITE_RUNTIME_PID ?? 0),
      preflight: process.env.WORKLITE_PREFLIGHT === '1',
    };
  }
}

@Module({ controllers: [RuntimeController] })
export class UpgradesModule {}

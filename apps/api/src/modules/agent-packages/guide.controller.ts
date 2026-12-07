import { Controller, Get, Header } from '@nestjs/common';
import { guideDataDirectory } from './agent-packages';
import { readGuideSections } from './guide-library';

@Controller('guide')
export class GuideController {
  @Get()
  @Header('Cache-Control', 'no-store')
  sections() {
    return readGuideSections(guideDataDirectory());
  }
}

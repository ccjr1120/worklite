import { Controller, Get, Header } from '@nestjs/common';
import type { WorkLiteGuideSection } from '@worklite/contracts';
import { workliteGuide } from './chat-guide';

@Controller('guide')
export class GuideController {
  @Get()
  @Header('Cache-Control', 'no-store')
  sections(): WorkLiteGuideSection[] {
    return Object.entries(workliteGuide).map(([id, { title, text }]) => ({ id, title, markdown: text }));
  }
}

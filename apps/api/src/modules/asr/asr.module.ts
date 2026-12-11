import { Module } from '@nestjs/common';
import { AsrController } from './asr.controller';

import { ChatModule } from '../chat/chat.module';

@Module({ imports: [ChatModule], controllers: [AsrController] })
export class AsrModule {}

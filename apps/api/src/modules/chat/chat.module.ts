import { Module } from '@nestjs/common';
import { CoderModule } from '../coder/coder.module';
import { EnginesModule } from '../engines/engines.module';
import { ModelProvidersModule } from '../model-providers/model-providers.module';
import { ChatService } from './chat.service';
import { CoderMemberService } from './coder-member.service';
import { ConversationsService } from './conversations.service';
import { GroupTurnService } from './group-turn.service';
import { DbRunRecorder } from './run-recorder.service';

@Module({
  imports: [CoderModule, EnginesModule, ModelProvidersModule],
  providers: [ConversationsService, DbRunRecorder, GroupTurnService, ChatService, CoderMemberService],
  exports: [ConversationsService, DbRunRecorder, GroupTurnService],
})
export class ChatModule {}

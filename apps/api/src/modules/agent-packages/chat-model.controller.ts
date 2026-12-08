import { BadRequestException, Body, ConflictException, Controller, Get, Header, InternalServerErrorException, Put } from '@nestjs/common';
import { GatewayService } from '../model-providers/gateway.service';
import { readChatModels, agentsRoot } from './agent-packages';
import { writeChatFile } from './chat-write';

export type ChatModelView = { current: string[]; available: string[] };
export type ChatModelUpdate = ChatModelView & { path: string; backupPath: string | null; diff: string };

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Global Chat model selection stored in chat-agent/model.json. */
@Controller('chat-model')
export class ChatModelController {
  constructor(private readonly gateway: GatewayService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async get(): Promise<ChatModelView> {
    const current = await readChatModels({ required: false }).catch((error: unknown) => {
      throw new InternalServerErrorException(`读取 Chat 模型配置失败：${reason(error)}`);
    });
    return { current, available: await this.gateway.agentModelIds() };
  }

  @Put()
  @Header('Cache-Control', 'no-store')
  async set(@Body() body: { model?: unknown } | undefined): Promise<ChatModelUpdate> {
    const model = typeof body?.model === 'string' ? body.model.trim() : '';
    if (!model) throw new BadRequestException('model 须为 <provider>/<model>。');
    const available = await this.gateway.agentModelIds();
    if (!available.includes(model)) throw new BadRequestException(`模型 ${model} 不可用：须为已连接且受支持的提供商模型。`);
    const result = await writeChatFile(
      { path: 'chat-agent/model.json', content: `${JSON.stringify({ model }, null, 2)}\n` },
      agentsRoot(),
    ).catch((error: unknown) => {
      const message = `写入 Chat 模型配置失败：${reason(error)}`;
      throw error instanceof Error && error.message.includes('正在修改') ? new ConflictException(message) : new InternalServerErrorException(message);
    });
    const current = await readChatModels().catch((error: unknown) => {
      throw new InternalServerErrorException(`模型已写入，但读取配置失败：${reason(error)}`);
    });
    return { current, available, ...result };
  }
}

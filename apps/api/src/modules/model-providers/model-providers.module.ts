import { Module } from '@nestjs/common';
import { ProviderProxyController } from './provider-proxy.controller';
import { GatewayController } from './gateway.controller';
import { GatewayService } from './gateway.service';

@Module({ controllers: [ProviderProxyController, GatewayController], providers: [GatewayService], exports: [GatewayService] })
export class ModelProvidersModule {}

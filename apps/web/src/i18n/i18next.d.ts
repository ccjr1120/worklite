import 'i18next';
import type zhAssistant from './locales/zh-CN/assistant.json';
import type zhCommon from './locales/zh-CN/common.json';
import type zhLogs from './locales/zh-CN/logs.json';
import type zhConnections from './locales/zh-CN/connections.json';
import type zhSettings from './locales/zh-CN/settings.json';
import type zhWorkspace from './locales/zh-CN/workspace.json';

declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: 'common';
    resources: {
      common: typeof zhCommon;
      workspace: typeof zhWorkspace;
      assistant: typeof zhAssistant;
      connections: typeof zhConnections;
      settings: typeof zhSettings;
      logs: typeof zhLogs;
    };
  }
}

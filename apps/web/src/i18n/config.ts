import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { applyDocumentLocale } from './locale';
import zhAssistant from './locales/zh-CN/assistant.json';
import zhCommon from './locales/zh-CN/common.json';
import zhLogs from './locales/zh-CN/logs.json';
import zhConnections from './locales/zh-CN/connections.json';
import zhSettings from './locales/zh-CN/settings.json';
import zhWorkspace from './locales/zh-CN/workspace.json';

const NAMESPACES = [
  'common',
  'workspace',
  'assistant',
  'connections',
  'settings',
  'logs',
] as const;

const resources = {
  'zh-CN': {
    common: zhCommon,
    workspace: zhWorkspace,
    assistant: zhAssistant,
    connections: zhConnections,
    settings: zhSettings,
    logs: zhLogs,
  },
} as const;


applyDocumentLocale();

void i18n.use(initReactI18next).init({
  resources,
  lng: 'zh-CN',
  fallbackLng: 'zh-CN',
  supportedLngs: ['zh-CN'],
  defaultNS: 'common',
  ns: [...NAMESPACES],
  interpolation: {
    escapeValue: false,
  },
  returnNull: false,
  saveMissing: import.meta.env.DEV,
  missingKeyHandler: (languages, namespace, key) => {
    if (import.meta.env.DEV) {
      console.warn(`[i18n] Missing key ${namespace}:${key} for ${languages.join(', ')}`);
    }
  },
  parseMissingKeyHandler: (key) => {
    if (import.meta.env.DEV) {
      return key;
    }
    return '';
  },
});

export { i18n };

import type { ArchitectureConfiguration } from '@worklite/contracts';
import diagram from './system.html?raw';

const placeholder = '<script id="architecture-config" type="application/json">null</script>';

export function architectureDocument(configuration: ArchitectureConfiguration): string {
  // Script elements parse closing tags even when their contents are JSON.
  const json = JSON.stringify(configuration).replaceAll('<', '\\u003c');
  return diagram.replace(placeholder, () => `<script id="architecture-config" type="application/json">${json}</script>`);
}

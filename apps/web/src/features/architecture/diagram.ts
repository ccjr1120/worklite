import type { ArchitectureConfiguration } from '@worklite/contracts';
import diagram from './system.html?raw';

export const viewportKey = 'worklite.architecture.viewport';
export const viewportMessage = 'worklite:architecture-viewport';

export type ArchitectureViewport = {
  scale: number;
  left: number;
  top: number;
  expanded: string[];
};

export function architectureViewport(value: unknown): ArchitectureViewport | undefined {
  if (!value || typeof value !== 'object') return;
  const { scale, left, top, expanded } = value as Partial<ArchitectureViewport>;
  if (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0 || scale > 4) return;
  if (typeof left !== 'number' || !Number.isFinite(left) || typeof top !== 'number' || !Number.isFinite(top)) return;
  if (!Array.isArray(expanded) || !expanded.every((key) => typeof key === 'string')) return;
  return { scale, left, top, expanded };
}

const configPlaceholder = '<script id="architecture-config" type="application/json">null</script>';
const viewportPlaceholder = '<script id="architecture-viewport" type="application/json">null</script>';

export function architectureDocument(configuration: ArchitectureConfiguration, viewport?: ArchitectureViewport): string {
  // Script elements parse closing tags even when their contents are JSON.
  const json = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c');
  return diagram
    .replace(configPlaceholder, () => `<script id="architecture-config" type="application/json">${json(configuration)}</script>`)
    .replace(viewportPlaceholder, () => `<script id="architecture-viewport" type="application/json">${json(viewport ?? null)}</script>`);
}

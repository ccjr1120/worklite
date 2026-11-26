import { asWorkflowRecord, readWorkflowOutputPath } from './workflow-values.ts';

export type ComposeWorkflowArticleConfig = {
  titlePath?: string;
  articlePath?: string;
  unusedImagePolicy?: 'drop' | 'append';
};

const WORKLITE_IMAGE_PLACEHOLDER_PATTERN = /!\[([^\]]*)\]\(\s*worklite-image:([^)\s]+)\s*\)/g;

function readComposeConfigString(config: unknown, key: keyof ComposeWorkflowArticleConfig): string | undefined {
  const record = asWorkflowRecord(config);
  const value = record?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function validateComposedWorkflowImage(value: unknown, label: string): { key?: string; imageCount: number } {
  const record = asWorkflowRecord(value);
  if (!record || record.type !== 'workflow_image' || record.mediaType !== 'image/png') {
    throw new Error(`${label} must be a generated workflow_image with mediaType image/png.`);
  }
  if (!Array.isArray(record.data) || record.data.length === 0) throw new Error(`${label} has no image data.`);
  for (const entry of record.data) {
    const data = asWorkflowRecord(entry);
    if (!data || typeof data.b64Json !== 'string' || !data.b64Json) throw new Error(`${label} has invalid image data.`);
  }
  if (record.key !== undefined && (typeof record.key !== 'string' || !record.key.trim())) throw new Error(`${label} has an invalid image key.`);
  return { ...(typeof record.key === 'string' && record.key.trim() ? { key: record.key.trim() } : {}), imageCount: record.data.length };
}

function scanMarkdownH1Headings(markdown: string): string[] {
  const headings: string[] = [];
  let fenceMarker: '`' | '~' | undefined;
  let fenceLength = 0;
  for (const line of markdown.split(/\r?\n/)) {
    const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const marker = fence[1][0] as '`' | '~';
      const length = fence[1].length;
      if (!fenceMarker) {
        fenceMarker = marker;
        fenceLength = length;
      } else if (marker === fenceMarker && length >= fenceLength && line.trim() === fence[1]) {
        fenceMarker = undefined;
        fenceLength = 0;
      }
      continue;
    }
    if (fenceMarker) continue;
    const heading = /^ {0,3}#(?!#)[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
    if (heading) headings.push(heading[1].trim());
  }
  if (fenceMarker) throw new Error('Compose requires every Markdown code fence to be closed.');
  return headings;
}

/**
 * Deterministic article composition/validation. It never silently repairs the
 * article: a malformed placeholder, missing image, duplicate key, or heading
 * mismatch fails the node so the run surface reports it.
 */
export function composeWorkflowArticle(input: unknown, config: unknown): string {
  const record = asWorkflowRecord(input) ?? {};
  const articleValue = record.article;
  let source: Record<string, unknown> | undefined;
  let markdown: string;
  if (typeof articleValue === 'string') {
    markdown = articleValue;
  } else {
    source = asWorkflowRecord(articleValue);
    if (!source) throw new Error('Compose requires an article string or JSON object.');
    const articlePath = readComposeConfigString(config, 'articlePath') ?? 'article';
    const located = readWorkflowOutputPath(source, articlePath);
    if (!located.exists || typeof located.value !== 'string') throw new Error(`Compose article path "${articlePath}" must resolve to a string.`);
    markdown = located.value;
  }
  const titlePath = readComposeConfigString(config, 'titlePath') ?? 'title';
  let expectedTitle: string | undefined;
  if (source) {
    const located = readWorkflowOutputPath(source, titlePath);
    if (located.exists && typeof located.value === 'string' && located.value.trim()) expectedTitle = located.value.trim();
  }

  const headings = scanMarkdownH1Headings(markdown);
  if (headings.length !== 1) throw new Error(`Compose requires exactly one H1 heading, found ${headings.length}.`);
  if (expectedTitle && headings[0] !== expectedTitle) {
    throw new Error(`Compose H1 "${headings[0]}" does not match title "${expectedTitle}".`);
  }

  const placeholderCount = (markdown.match(/worklite-image:/g) ?? []).length;
  const placeholders = [...markdown.matchAll(WORKLITE_IMAGE_PLACEHOLDER_PATTERN)];
  if (placeholderCount !== placeholders.length) throw new Error('Compose found a malformed worklite-image placeholder.');

  const rawImages = record.images;
  const imageEntries = Array.isArray(rawImages) ? rawImages : [];
  const flattenedImages: unknown[] = [];
  for (const entry of imageEntries) {
    if (Array.isArray(entry)) flattenedImages.push(...entry);
    else flattenedImages.push(entry);
  }
  const imageReferences: Array<{ key?: string; position: number }> = [];
  const explicitKeys = new Set<string>();
  let imagePosition = 0;
  for (const entry of flattenedImages) {
    const image = validateComposedWorkflowImage(entry, 'Inline image');
    if (image.imageCount === 1 && image.key) {
      if (explicitKeys.has(image.key)) throw new Error(`Compose found duplicate image key "${image.key}".`);
      explicitKeys.add(image.key);
    }
    for (let index = 0; index < image.imageCount; index += 1) {
      imagePosition += 1;
      imageReferences.push({ position: imagePosition, ...(image.imageCount === 1 && image.key ? { key: image.key } : {}) });
    }
  }

  const imageByReference = new Map<string, number>();
  for (const image of imageReferences) imageByReference.set(String(image.position), image.position);
  for (const image of imageReferences) if (image.key) imageByReference.set(image.key, image.position);
  const availableKeys = [...imageByReference.keys()].sort();
  const referencedPositions = new Set<number>();
  for (const placeholder of placeholders) {
    const key = placeholder[2];
    const position = imageByReference.get(key);
    if (position === undefined) throw new Error(`Compose placeholder references missing image "${key}". Available keys: ${availableKeys.join(', ') || '(none)'}.`);
    referencedPositions.add(position);
  }

  validateComposedWorkflowImage(record.coverImage, 'Cover image');

  const unused = imageReferences.filter((image) => !referencedPositions.has(image.position));
  const policy = readComposeConfigString(config, 'unusedImagePolicy') ?? 'drop';
  if (policy === 'append' && unused.length > 0) {
    const appended = unused.map((image) => {
      const key = image.key ?? String(image.position);
      return `![${key}](worklite-image:${key})`;
    }).join('\n\n');
    markdown = `${markdown.trimEnd()}\n\n${appended}\n`;
  }
  if (unused.length > 0 && policy === 'drop') {
    // Explicitly documented policy: unused generated images are dropped from the
    // article rather than forced in, keeping the author's outline authoritative.
  }
  return markdown;
}

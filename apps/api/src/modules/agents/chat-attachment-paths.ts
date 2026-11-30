/**
 * How a user's pasted images travel to a delegated Agent that cannot read WorkLite attachment URLs.
 * The images are written to local files and their absolute paths are appended to the task text in
 * one fixed block, so a child Agent can be handed the same block without any extra state.
 */
const ATTACHMENT_BLOCK_HEADER = '[附件图片]';

export type MaterializedImage = { path: string; mimeType: string };

// The same raster formats the attachment store accepts; SVG stays out because it can carry script.
const IMAGE_EXTENSIONS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const EXTENSION_MIME_TYPES = Object.fromEntries(Object.entries(IMAGE_EXTENSIONS).map(([mime, extension]) => [extension, mime]));

export function imageExtensionForMime(mimeType: string): string | undefined {
  return IMAGE_EXTENSIONS[mimeType];
}

/** Renders `[附件图片]` followed by one numbered `path (mime)` line per image. */
export function formatAttachmentBlock(images: readonly MaterializedImage[]): string {
  if (images.length === 0) return '';
  return [ATTACHMENT_BLOCK_HEADER, ...images.map((image, index) => `${index + 1}. ${image.path} (${image.mimeType})`)].join('\n');
}

// A line is accepted only when it is an absolute, traversal-free path to a whitelisted image type whose
// extension agrees with its declared mime type. Anything else in a task is plain text, never a path.
const ENTRY_PATTERN = /^\d{1,2}\. (\/[^\s()]+) \((image\/[a-z]+)\)$/;

function validEntry(line: string): MaterializedImage | null {
  const match = ENTRY_PATTERN.exec(line);
  if (!match) return null;
  const [, path, mimeType] = match as unknown as [string, string, string];
  if (path.split('/').some((segment) => segment === '..' || segment === '.')) return null;
  const extension = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase();
  if (!extension || EXTENSION_MIME_TYPES[extension] !== mimeType) return null;
  return { path, mimeType };
}

/** Reads the images listed in every attachment block of a task; malformed or unsafe lines are dropped. */
export function parseAttachmentBlock(task: string): MaterializedImage[] {
  const lines = task.split(/\r?\n/);
  const images: MaterializedImage[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]!.trim() !== ATTACHMENT_BLOCK_HEADER) continue;
    for (index += 1; index < lines.length; index += 1) {
      const entry = validEntry(lines[index]!.trim());
      if (!entry) { index -= 1; break; }
      images.push(entry);
    }
  }
  return images;
}

/** Appends the images to a task, skipping any path the task already lists. */
export function appendAttachmentBlock(task: string, images: readonly MaterializedImage[]): string {
  const known = new Set(parseAttachmentBlock(task).map((image) => image.path));
  const missing = images.filter((image) => !known.has(image.path));
  if (missing.length === 0) return task;
  return `${task.trimEnd()}${task.trim() ? '\n\n' : ''}${formatAttachmentBlock(missing)}`;
}

/**
 * The images an Agent was given through its task. A delegated lead receives its task as
 * `{ conversation: [...] }` (the execution's messages); the latest user message there carries the
 * block. A sub-Agent receives a plain string. Anything else carries no images.
 */
export function attachmentImagesInTask(task: unknown): MaterializedImage[] {
  if (typeof task === 'string') return parseAttachmentBlock(task);
  const conversation = task && typeof task === 'object' ? (task as { conversation?: unknown }).conversation : undefined;
  if (!Array.isArray(conversation)) return [];
  const latest = [...conversation].reverse().find((message) => message && typeof message === 'object' && (message as { role?: unknown }).role === 'user') as { content?: unknown } | undefined;
  return typeof latest?.content === 'string' ? parseAttachmentBlock(latest.content) : [];
}

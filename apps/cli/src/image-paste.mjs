import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, extname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NativeImage } from '@opentui/core';

const typesByExtension = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
};
export const imageTypes = [...new Set(Object.values(typesByExtension))];
export const maxImageBytes = 10 * 1024 * 1024;

function imagePath(text) {
  try {
    const path = text.startsWith('file://') ? fileURLToPath(text) : text;
    return isAbsolute(path) && !path.includes('\0') && Object.hasOwn(typesByExtension, extname(path).toLowerCase()) ? path : null;
  } catch {
    return null;
  }
}

/** Terminals paste file URLs, literal paths, or shell-escaped paths when files are dropped. */
export function droppedImagePaths(text) {
  const input = text.trim();
  const parts = input.match(/(?:'[^']*'|"[^"]*"|\\[\s\S]|[^\s'"\\])+|\s+/g);
  if (parts && parts.join('') === input) {
    const paths = parts.filter((part) => part.trim()).map((token) => imagePath(token.replace(
      /'([^']*)'|"([^"]*)"|\\([\s\S])/g,
      (_, single, double, escaped) => single ?? double?.replace(/\\(["\\])/g, '$1') ?? escaped,
    )));
    if (paths.every(Boolean)) return paths;
  }
  const path = !/[\r\n]/.test(input) && imagePath(input);
  return path ? [path] : [];
}

export async function readDroppedImage(path) {
  const fileName = basename(path);
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error(`Not a regular image file: ${fileName}`);
    if (info.size > maxImageBytes) throw new Error(`Image exceeds 10 MB: ${fileName}`);
    // Keep the read bounded even if the file grows after stat.
    const bytes = Buffer.alloc(info.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > info.size) throw new Error(`Image changed while reading: ${fileName}`);
    return { bytes: bytes.subarray(0, size), mimeType: typesByExtension[extname(path).toLowerCase()], fileName };
  } finally {
    await file.close();
  }
}

export function imageThumbnail({ bytes, mimeType }) {
  if (!bytes.length) throw new Error('Image is empty.');
  if (bytes.length > maxImageBytes) throw new Error('Image exceeds 10 MB.');
  const image = NativeImage.decode(bytes);
  try {
    if (`image/${image.info().format}` !== mimeType) throw new Error('Image data does not match its file type.');
    const scale = Math.min(1, 240 / image.width, 120 / image.height);
    return scale === 1 ? image.retain() : image.resize({
      width: Math.max(1, Math.round(image.width * scale)), height: Math.max(1, Math.round(image.height * scale)),
    });
  } finally {
    image.dispose();
  }
}

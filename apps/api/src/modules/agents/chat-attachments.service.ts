import { BadRequestException, Inject, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, PayloadTooLargeException, UnsupportedMediaTypeException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { and, eq, inArray, lte } from 'drizzle-orm';
import { chatAttachments, type Database } from '@worklite/db';
import { chatAttachmentImagePattern, type ChatAttachmentView } from '@worklite/contracts';
import { DATABASE } from '../../infrastructure/database.module';
import { imageExtensionForMime, type MaterializedImage } from './chat-attachment-paths';

type Attachment = typeof chatAttachments.$inferSelect;

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
// SVG is excluded because an inline SVG document can carry script.
const ATTACHMENT_MIME_TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const DEFAULT_RETENTION_HOURS = 12;
const PRUNE_INTERVAL_MS = 10 * 60 * 1000;
const ATTACHMENT_ROUTE = '/api/chat/attachments/';
/** Local copies handed to a delegated Agent: bounded per dispatch so one message cannot fill the disk. */
export const MAX_MATERIALIZED_IMAGES = 8;
const MAX_MATERIALIZED_BYTES = 20 * 1024 * 1024;
const MATERIALIZED_DIRECTORY = 'chat-attachment-files';
const CONVERSATION_DIRECTORY = /^[A-Za-z0-9_-]{1,128}$/;

/** Replaces attachment image references for channels that cannot load WorkLite URLs. */
export function attachmentImagesAsText(markdown: string): string {
  return markdown.replace(chatAttachmentImagePattern(), (_match, alt: string, id: string) => `[图片：${alt.trim() || id}，请在 Web 查看]`);
}

type AttachmentImageReference = { alt: string; id: string };

/** Lists the Chat attachment images embedded in a reply, in the order they appear. */
function attachmentImageReferences(markdown: string): AttachmentImageReference[] {
  return Array.from(markdown.matchAll(chatAttachmentImagePattern()), (match) => ({ alt: (match[1] ?? '').trim(), id: match[2]! }));
}

/**
 * Removes attachment image markdown from a reply so a channel can send the images as native
 * media instead of exposing a URL it cannot render.
 */
export function detachAttachmentImages(markdown: string): { text: string; references: AttachmentImageReference[] } {
  const references = attachmentImageReferences(markdown);
  // Remove the line the reference occupied, but keep surrounding blank-line paragraphs intact.
  const text = markdown.replace(chatAttachmentImagePattern(), '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text, references };
}

@Injectable()
export class ChatAttachmentsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ChatAttachmentsService.name);
  private timer: NodeJS.Timeout | undefined;
  readonly retentionHours: number;

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly config: ConfigService,
  ) {
    const configured = this.config.get<string>('CHAT_ATTACHMENT_RETENTION_HOURS');
    const hours = configured === undefined || configured === '' ? DEFAULT_RETENTION_HOURS : Number(configured);
    if (!Number.isFinite(hours) || hours <= 0) this.logger.warn(`CHAT_ATTACHMENT_RETENTION_HOURS=${configured} is not a positive number; using ${DEFAULT_RETENTION_HOURS} hours.`);
    this.retentionHours = Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_RETENTION_HOURS;
  }

  onModuleInit(): void {
    if (process.env.WORKLITE_PREFLIGHT === '1') return;
    this.timer = setInterval(() => void this.pruneSafely(), PRUNE_INTERVAL_MS);
    this.timer.unref();
    void this.pruneSafely();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async create(workspaceId: string, input: { mimeType: string; body: Buffer; fileName?: string; conversationId?: string }): Promise<ChatAttachmentView> {
    const mimeType = input.mimeType.split(';')[0]!.trim().toLowerCase();
    const extension = ATTACHMENT_MIME_TYPES[mimeType];
    if (!extension) throw new UnsupportedMediaTypeException('仅支持 PNG、JPEG、GIF 或 WebP 图片。');
    if (input.body.length === 0) throw new BadRequestException('图片内容为空。');
    if (input.body.length > MAX_ATTACHMENT_BYTES) throw new PayloadTooLargeException('图片不能超过 10 MB。');
    const id = `att_${randomUUID()}`;
    const fileName = input.fileName?.replace(/[\\/\r\n]/g, '_').trim().slice(0, 200) || `${id}.${extension}`;
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + this.retentionHours * 3_600_000);
    const path = this.filePath(id);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, input.body);
    try {
      this.db.insert(chatAttachments).values({
        id, workspaceId, fileName, mimeType, size: input.body.length,
        conversationId: input.conversationId || null, createdAt, expiresAt,
      }).run();
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
    return this.view({ id, fileName, mimeType, size: input.body.length, expiresAt });
  }

  /** Returns a live attachment and its file path; expired records are treated as already removed. */
  open(workspaceId: string, id: string, now = new Date()): { attachment: Attachment; path: string } {
    const attachment = this.db.select().from(chatAttachments).where(and(eq(chatAttachments.id, id), eq(chatAttachments.workspaceId, workspaceId))).get();
    if (!attachment || attachment.expiresAt.getTime() <= now.getTime()) throw new NotFoundException('图片已过期或不存在。');
    return { attachment, path: this.filePath(id) };
  }

  /**
   * Describes a live attachment without reading its file, for a consumer that must judge the
   * image before loading it. Expired and unknown ids return null.
   */
  describe(workspaceId: string, id: string): { id: string; fileName: string; mimeType: string; size: number } | null {
    let attachment: Attachment;
    try { attachment = this.open(workspaceId, id).attachment; }
    catch { return null; }
    return { id: attachment.id, fileName: attachment.fileName, mimeType: attachment.mimeType, size: attachment.size };
  }

  /**
   * Reads a live attachment's bytes for a consumer that needs the file itself rather than a URL,
   * such as handing a user-pasted image to a project executor. An attachment that has expired or
   * been removed returns null so the consumer can continue without it instead of failing the task.
   */
  async load(workspaceId: string, id: string): Promise<{ fileName: string; mimeType: string; body: Buffer } | null> {
    let opened: { attachment: Attachment; path: string };
    try { opened = this.open(workspaceId, id); }
    catch { return null; }
    try { return { fileName: opened.attachment.fileName, mimeType: opened.attachment.mimeType, body: await readFile(opened.path) }; }
    catch { return null; }
  }

  /**
   * Writes live attachment images to local files so an Agent that reads the file system, not WorkLite
   * URLs, can open them. Files live beside the attachment store, never in a user project, in one
   * directory per conversation and are named by content hash, so the same image is stored once.
   * Unknown, expired, non-image, oversized and over-budget attachments are skipped.
   */
  async materialize(workspaceId: string, conversationId: string, ids: readonly string[]): Promise<MaterializedImage[]> {
    if (!CONVERSATION_DIRECTORY.test(conversationId)) throw new BadRequestException('Invalid conversation id.');
    const directory = join(this.materializedRoot(), conversationId);
    const written: MaterializedImage[] = [];
    let remaining = MAX_MATERIALIZED_BYTES;
    for (const id of [...new Set(ids)]) {
      if (written.length >= MAX_MATERIALIZED_IMAGES) break;
      const file = await this.load(workspaceId, id);
      const extension = file ? imageExtensionForMime(file.mimeType) : undefined;
      if (!file || !extension || file.body.length === 0 || file.body.length > MAX_ATTACHMENT_BYTES || file.body.length > remaining) continue;
      const path = join(directory, `${createHash('sha256').update(file.body).digest('hex').slice(0, 32)}.${extension}`);
      if (!path.startsWith(`${directory}${sep}`)) continue;
      if (!written.some((image) => image.path === path)) {
        await mkdir(directory, { recursive: true });
        const staging = `${path}.${randomUUID()}.tmp`;
        await writeFile(staging, file.body, { mode: 0o644 });
        await rename(staging, path);
        remaining -= file.body.length;
        written.push({ path, mimeType: file.mimeType });
      }
    }
    return written;
  }

  async remove(workspaceId: string, id: string): Promise<void> {
    const deleted = this.db.delete(chatAttachments).where(and(eq(chatAttachments.id, id), eq(chatAttachments.workspaceId, workspaceId))).returning({ id: chatAttachments.id }).all();
    if (!deleted.length) throw new NotFoundException('图片已过期或不存在。');
    await rm(this.filePath(id), { force: true });
  }

  /** Deletes expired attachment records and their files; returns the number removed. */
  async prune(now = new Date()): Promise<number> {
    const expired = this.db.select({ id: chatAttachments.id }).from(chatAttachments).where(lte(chatAttachments.expiresAt, now)).all();
    if (!expired.length) return 0;
    const ids = expired.map((row) => row.id);
    this.db.delete(chatAttachments).where(inArray(chatAttachments.id, ids)).run();
    await Promise.all(ids.map((id) => rm(this.filePath(id), { force: true })));
    return ids.length;
  }

  /** Removes local image copies older than the attachment retention, and conversation directories left empty. */
  async pruneMaterialized(now = new Date()): Promise<number> {
    const root = this.materializedRoot();
    const cutoff = now.getTime() - this.retentionHours * 3_600_000;
    let removed = 0;
    for (const conversation of await readdir(root).catch(() => [])) {
      const directory = join(root, conversation);
      for (const name of await readdir(directory).catch(() => [])) {
        const modified = await stat(join(directory, name)).then((info) => info.mtimeMs).catch(() => undefined);
        if (modified !== undefined && modified <= cutoff) { await rm(join(directory, name), { force: true }); removed += 1; }
      }
      if ((await readdir(directory).catch(() => ['x'])).length === 0) await rm(directory, { recursive: true, force: true });
    }
    return removed;
  }

  private async pruneSafely(): Promise<void> {
    try {
      await this.pruneMaterialized();
      const removed = await this.prune();
      if (removed) this.logger.log(`Removed ${removed} expired Chat attachment(s).`);
    } catch (error) {
      this.logger.warn(`Chat attachment cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private materializedRoot(): string {
    return resolve(dirname(this.databasePath()), MATERIALIZED_DIRECTORY);
  }

  private databasePath(): string {
    const configuredSqlitePath = this.config.get<string>('SQLITE_PATH') ?? '../../.data/deployment/worklite.db';
    return isAbsolute(configuredSqlitePath) ? configuredSqlitePath : resolve(process.cwd(), configuredSqlitePath);
  }

  private filePath(id: string): string {
    if (!/^att_[A-Za-z0-9-]+$/.test(id)) throw new NotFoundException('图片已过期或不存在。');
    return resolve(dirname(this.databasePath()), 'chat-attachments', id);
  }

  private view(attachment: Pick<Attachment, 'id' | 'fileName' | 'mimeType' | 'size' | 'expiresAt'>): ChatAttachmentView {
    const url = `${ATTACHMENT_ROUTE}${attachment.id}`;
    const alt = attachment.fileName.replace(/[[\]()\n]/g, ' ').trim();
    return { id: attachment.id, fileName: attachment.fileName, mimeType: attachment.mimeType, size: attachment.size, url, markdown: `![${alt}](${url})`, expiresAt: attachment.expiresAt.toISOString() };
  }
}

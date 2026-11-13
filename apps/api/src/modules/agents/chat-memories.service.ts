import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { CHAT_MEMORY_CATEGORIES, CHAT_MEMORY_DEFAULT_CATEGORY, type ChatMemoryCategory, type ChatMemoryList, type ChatMemoryView, type SaveChatMemoryRequest, type UpdateChatMemoryRequest } from '@worklite/contracts';
import { chatMemories, type ChatMemory, type Database } from '@worklite/db';
import { DATABASE } from '../../infrastructure/database.module';

export const CHAT_MEMORY_CONTENT_MAX_CHARS = 2000;
export const CHAT_MEMORY_MAX_COUNT = 100;
// The prompt contains guidance only; memory contents and catalogs are retrieved on demand.
export function buildChatMemoriesPrompt(_memories: Array<{ id: string; content: string; category: ChatMemoryCategory }> = []): string {
  return 'Long-term memory is available through search_memories. Search by relevant project or topic when needed; read exact entries with list_memories and memoryId. Do not list or inject all memories at the start of a turn. Save only durable user-stated facts and preferences.';
}

const toView = (row: ChatMemory): ChatMemoryView => ({
  id: row.id,
  content: row.content,
  category: row.category,
  sourceConversationId: row.sourceConversationId,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

@Injectable()
export class ChatMemoriesService {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async list(workspaceId: string, filter: { category?: ChatMemoryCategory; query?: string; limit?: number } = {}): Promise<ChatMemoryList> {
    const category = this.validateCategory(filter.category);
    const rows = await this.db.select().from(chatMemories)
      .where(category ? and(eq(chatMemories.workspaceId, workspaceId), eq(chatMemories.category, category)) : eq(chatMemories.workspaceId, workspaceId))
      .orderBy(desc(chatMemories.updatedAt));
    if (filter.query !== undefined && (typeof filter.query !== 'string' || !filter.query.trim() || filter.query.length > 240)) throw new ConflictException('query must contain 1 to 240 characters.');
    if (filter.limit !== undefined && (!Number.isSafeInteger(filter.limit) || filter.limit < 1 || filter.limit > 100)) throw new ConflictException('limit must be an integer from 1 to 100.');
    const terms = filter.query?.trim().toLocaleLowerCase().split(/\s+/) ?? [];
    const matches = rows.filter((row) => terms.every((term) => row.content.toLocaleLowerCase().includes(term)));
    return { items: matches.slice(0, filter.limit ?? (terms.length ? 20 : 100)).map(toView) };
  }

  async get(workspaceId: string, id: string): Promise<ChatMemoryView> {
    const [row] = await this.db.select().from(chatMemories).where(and(eq(chatMemories.id, id), eq(chatMemories.workspaceId, workspaceId))).limit(1);
    if (!row) throw new NotFoundException('Memory not found');
    return toView(row);
  }

  async save(workspaceId: string, input: SaveChatMemoryRequest): Promise<ChatMemoryView> {
    const content = this.validateContent(input.content);
    const category = this.validateCategory(input.category) ?? CHAT_MEMORY_DEFAULT_CATEGORY;
    const existing = await this.db.select({ id: chatMemories.id }).from(chatMemories).where(eq(chatMemories.workspaceId, workspaceId));
    if (existing.length >= CHAT_MEMORY_MAX_COUNT) throw new ConflictException(`Memory limit of ${CHAT_MEMORY_MAX_COUNT} entries reached; delete an obsolete memory before saving a new one.`);
    const row: ChatMemory = {
      id: `mem_${randomUUID()}`,
      workspaceId,
      content,
      category,
      sourceConversationId: typeof input.sourceConversationId === 'string' && input.sourceConversationId ? input.sourceConversationId : null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await this.db.insert(chatMemories).values(row);
    return toView(row);
  }

  async update(workspaceId: string, id: string, input: UpdateChatMemoryRequest): Promise<ChatMemoryView> {
    const content = input.content === undefined ? undefined : this.validateContent(input.content);
    const category = this.validateCategory(input.category);
    if (content === undefined && category === undefined) throw new ConflictException('Provide content, category, or both.');
    const updated = await this.db.update(chatMemories).set({ ...(content === undefined ? {} : { content }), ...(category === undefined ? {} : { category }), updatedAt: new Date() }).where(and(eq(chatMemories.id, id), eq(chatMemories.workspaceId, workspaceId))).returning();
    if (updated.length === 0) throw new NotFoundException('Memory not found');
    return toView(updated[0]);
  }

  async remove(workspaceId: string, id: string): Promise<void> {
    const deleted = await this.db.delete(chatMemories).where(and(eq(chatMemories.id, id), eq(chatMemories.workspaceId, workspaceId)));
    if (deleted.changes === 0) throw new NotFoundException('Memory not found');
  }

  private validateContent(content: unknown): string {
    if (typeof content !== 'string' || !content.trim() || content.length > CHAT_MEMORY_CONTENT_MAX_CHARS) throw new ConflictException(`content must be a non-empty string no longer than ${CHAT_MEMORY_CONTENT_MAX_CHARS} characters.`);
    return content.trim();
  }

  private validateCategory(category: unknown): ChatMemoryCategory | undefined {
    if (category === undefined) return undefined;
    if (typeof category !== 'string' || !(CHAT_MEMORY_CATEGORIES as readonly string[]).includes(category)) throw new ConflictException(`category must be one of: ${CHAT_MEMORY_CATEGORIES.join(', ')}.`);
    return category as ChatMemoryCategory;
  }
}

import { describe, expect, it } from 'vitest';
import { appendAttachmentBlock, attachmentImagesInTask, formatAttachmentBlock, parseAttachmentBlock } from './chat-attachment-paths';

const PNG = { path: '/data/chat-attachment-files/chat_1/aa11.png', mimeType: 'image/png' };
const JPG = { path: '/data/chat-attachment-files/chat_1/bb22.jpg', mimeType: 'image/jpeg' };

describe('attachment block', () => {
  it('appends a numbered block and reads it back', () => {
    const task = appendAttachmentBlock('按设计稿实现', [PNG, JPG]);
    expect(task).toBe('按设计稿实现\n\n[附件图片]\n1. /data/chat-attachment-files/chat_1/aa11.png (image/png)\n2. /data/chat-attachment-files/chat_1/bb22.jpg (image/jpeg)');
    expect(parseAttachmentBlock(task)).toEqual([PNG, JPG]);
  });

  it('leaves the task unchanged without images and skips paths it already lists', () => {
    expect(appendAttachmentBlock('任务', [])).toBe('任务');
    const once = appendAttachmentBlock('任务', [PNG]);
    expect(appendAttachmentBlock(once, [PNG])).toBe(once);
    expect(parseAttachmentBlock(appendAttachmentBlock(once, [PNG, JPG]))).toEqual([PNG, JPG]);
  });

  it('rejects traversal, relative paths, non-image types and mismatched extensions', () => {
    const task = ['[附件图片]',
      '1. /data/../etc/passwd.png (image/png)',
      '2. relative/a.png (image/png)'].join('\n');
    expect(parseAttachmentBlock(task)).toEqual([]);
    for (const line of ['1. /data/x/a.svg (image/svg+xml)', '1. /data/x/a.png (image/jpeg)', '1. /data/x/a.txt (text/plain)', '1. /data/./a.png (image/png)', '1. /data/x/a b.png (image/png)']) {
      expect(parseAttachmentBlock(`[附件图片]\n${line}`)).toEqual([]);
    }
  });

  it('ignores image-looking paths outside a block', () => {
    expect(parseAttachmentBlock('1. /data/x/a.png (image/png)')).toEqual([]);
  });

  it('reads a lead task given as a conversation from its latest user message only', () => {
    const old = appendAttachmentBlock('旧图', [JPG]);
    const latest = appendAttachmentBlock('新图', [PNG]);
    const conversation = [{ role: 'user', content: old }, { role: 'assistant', content: appendAttachmentBlock('回显', [JPG]) }, { role: 'user', content: latest }];
    expect(attachmentImagesInTask({ conversation })).toEqual([PNG]);
    expect(attachmentImagesInTask({ conversation: [{ role: 'user', content: '没有图' }] })).toEqual([]);
    expect(attachmentImagesInTask({ other: latest })).toEqual([]);
    expect(attachmentImagesInTask(null)).toEqual([]);
  });

  it('formats nothing for an empty list', () => { expect(formatAttachmentBlock([])).toBe(''); });
});

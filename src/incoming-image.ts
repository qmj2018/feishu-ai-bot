import { imageSize } from 'image-size';
import type { Readable } from 'node:stream';
import type { PromptImage } from './types.js';

export function imageMessage(raw: string, mentions: { key: string; id?: { open_id?: string } }[] = []) {
  const body = JSON.parse(raw);
  const keys: unknown[] = [];
  const lines: string[] = [];
  if (body.image_key) keys.push(body.image_key);
  else {
    if (typeof body.title === 'string') lines.push(body.title);
    for (const row of body.content) {
      let line = '';
      for (const part of row) {
        if (part.tag === 'img') keys.push(part.image_key);
        if (part.tag === 'at') {
          line += mentions.find(m => m.key === part.user_id || (m.id?.open_id && m.id.open_id === part.user_id))?.key || '';
          continue;
        }
        if (typeof part.text === 'string') line += part.text;
      }
      lines.push(line);
    }
  }
  if (!keys.length) return mentions.length ? { text: lines.join('\n') } : null;
  const key = keys[0];
  if (!keys.length || typeof key !== 'string' || !/^[\w-]{1,256}$/.test(key)) return null;
  const question = lines.join('\n').trim();
  return { imageKey: key, multiple: keys.length > 1,
    text: question ? '请结合附图回答以下问题：\n' + question : '请结合当前对话分析这张图片，说明重要信息和建议。' };
}

export async function readImage(stream: Readable): Promise<PromptImage> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > 5 * 1024 * 1024) throw new Error('Image too large');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  const { type, width, height } = imageSize(bytes);
  if (!type || !['png', 'jpg', 'webp'].includes(type) || !width || !height || width * height > 25_000_000)
    throw new Error('Unsupported image');
  return { mimeType: 'image/' + (type === 'jpg' ? 'jpeg' : type), data: bytes.toString('base64') };
}

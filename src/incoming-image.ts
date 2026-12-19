import { imageSize } from 'image-size';
import type { Readable } from 'node:stream';
import type { PromptImage } from './types.js';

type Mentions = { key: string; id?: { open_id?: string } }[];

export function postContent(body: any, mentions?: Mentions) {
  const post = Array.isArray(body.content) ? body : Object.values(body).find((item: any) => Array.isArray(item?.content)) as any;
  if (!post) return;
  const keys: unknown[] = [];
  const lines: string[] = [];
  if (typeof post.title === 'string') lines.push(post.title);
  for (const row of post.content) {
    let line = '';
    for (const part of row) {
      if (part.tag === 'img') { keys.push(part.image_key); if (!mentions) line += '[image]'; }
      else if (part.tag === 'at') line += mentions
        ? mentions.find(m => m.key === part.user_id || (m.id?.open_id && m.id.open_id === part.user_id))?.key || ''
        : '@' + (part.user_name || '群成员');
      else if (typeof part.text === 'string') line += part.text;
      else if (part.tag === 'a') line += part.href || '';
    }
    lines.push(line);
  }
  return { text: lines.filter(Boolean).join('\n'), keys };
}

export function imageMessage(raw: string, mentions: Mentions = []) {
  const body = JSON.parse(raw);
  const post = body.image_key ? { keys: [body.image_key], text: '' } : postContent(body, mentions);
  if (!post) return null;
  const { keys, text } = post;
  if (!keys.length) return mentions.length ? { text } : null;
  const key = keys[0];
  if (typeof key !== 'string' || !/^[\w-]{1,256}$/.test(key)) return null;
  const question = text.trim();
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

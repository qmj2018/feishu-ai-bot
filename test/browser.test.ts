import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@larksuiteoapi/node-sdk';
import { browserOptions } from '../src/browser-debug.js';
import { browserTurn, createImageReply, createVideoReply } from '../src/browser-reply.js';
import { Bridge } from '../src/bridge.js';
import { BUILD_ROOT } from '../src/paths.js';

// Minimal container for testing framing and transport, without a video decoder.
const mp4 = Buffer.from('000000146674797069736f6d0000000069736f6d000000106d6f6f760000000866726565000000096d64617401', 'hex');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

const jpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/' +
  '2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAACAAIDASIAAhEBAxEB/' +
  '8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKpAB//Z',
  'base64',
);

function outputPath(prompt: string) {
  const match = /--output '([^']+\/1\.png)'/.exec(prompt);
  assert.ok(match);
  return match[1];
}

test('browser accepts web pages, ordered clicks and bounded viewports', () => {
  for (const invalid of ['file:///etc/passwd', 'data:text/plain,a', 'http://name:password@localhost/', 'invalid']) {
    assert.throws(() => browserOptions([invalid]), /HTTP/);
  }
  const address = 'http://localhost:3000';
  for (const size of ['0x900', '12345x2', '10x0', '390']) {
    assert.throws(() => browserOptions([address, '--viewport', size]), /视口/);
  }
  const options = browserOptions([address, '--click', '#open', '--click', 'text=Next', '--viewport', '390x844']);
  assert.deepEqual(options.clicks, ['#open', 'text=Next']);
  assert.deepEqual(options.viewport, { width: 390, height: 844 });
  assert.equal(browserTurn('hello'), undefined);
  assert.doesNotMatch(browserTurn('帮我调试页面').prompt, /--output/);
});

test('Feishu SDK uploads PNG, JPEG and MP4 files and replies to the original message', async t => {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ url: req.url, body: Buffer.concat(chunks) });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ code: 0, data: { image_key: 'img_test', file_key: 'file_test' } }));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const client = new Client({ appId: 'test', appSecret: 'test', disableTokenCache: true,
    domain: 'http://127.0.0.1:' + address.port });
  await createImageReply(client.im.v1.image, client.im.v1.message)('m1', png);
  assert.deepEqual(calls.map(call => call.url), ['/open-apis/im/v1/images', '/open-apis/im/v1/messages/m1/reply']);
  const upload = calls[0].body.toString('latin1');
  assert.match(upload, /name="image_type"\r\n\r\nmessage/);
  assert.match(upload, /name="image"; filename="image\.png"\r\nContent-Type: image\/png/);
  assert.ok(calls[0].body.includes(png));
  assert.deepEqual(JSON.parse(calls[1].body.toString()), { msg_type: 'image', content: '{"image_key":"img_test"}' });
  await createImageReply(client.im.v1.image, client.im.v1.message)('m2', jpeg);
  assert.match(calls[2].body.toString('latin1'), /filename="image\.jpg"\r\nContent-Type: image\/jpeg/);
  assert.ok(calls[2].body.includes(jpeg));
  assert.equal(calls[3].url, '/open-apis/im/v1/messages/m2/reply');
  await createVideoReply(client.im.v1.file, client.im.v1.message)('m3', mp4);
  assert.equal(calls[4].url, '/open-apis/im/v1/files');
  const video = calls[4].body.toString('latin1');
  assert.match(video, /name="file_type"\r\n\r\nmp4/);
  assert.match(video, /name="file"; filename="video\.mp4"/);
  assert.ok(calls[4].body.includes(mp4));
  assert.equal(calls[5].url, '/open-apis/im/v1/messages/m3/reply');
  assert.deepEqual(JSON.parse(calls[5].body.toString()), { msg_type: 'media', content: '{"file_key":"file_test"}' });
});

test('video delivery rejects invalid, oversized and linked files and ignores unsolicited images', async t => {
  const turn = browserTurn('把 demo.mp4 发给我');
  t.after(() => turn.cleanup());
  assert.doesNotMatch(turn.prompt, /browser-debug/);
  const dir = /本轮专用目录 '([^']+)'/.exec(turn.prompt)[1];
  fs.writeFileSync(path.join(dir, '1.png'), png);
  fs.writeFileSync(path.join(dir, '1.mp4'), mp4.subarray(0, -1));
  fs.writeFileSync(path.join(dir, '2.mp4'), mp4);
  fs.truncateSync(path.join(dir, '2.mp4'), 31 * 1024 * 1024);
  fs.symlinkSync('2.mp4', path.join(dir, '3.mp4'));
  const warnings = [], sent = [];
  const send = async data => { sent.push(data); };
  await turn.deliver(send, async msg => warnings.push(msg), () => true, send);
  assert.deepEqual(sent, []);
  assert.equal(warnings.length, 3);
  for (const warning of warnings) assert.match(warning, /视频无效/);
});

test('existing images can be returned without a browser and mismatched file types are rejected', async t => {
  const turn = browserTurn('把项目里的 preview.jpg 发给我');
  t.after(() => turn.cleanup());
  assert.doesNotMatch(turn.prompt, /browser-debug/);
  const dir = /本轮专用目录 '([^']+)'/.exec(turn.prompt)[1];
  fs.writeFileSync(path.join(dir, '1.jpeg'), jpeg);
  fs.writeFileSync(path.join(dir, '2.jpg'), png);
  fs.writeFileSync(path.join(dir, '3.png'), png);
  const sent = [], warnings = [];
  await turn.deliver(async data => { sent.push(data); }, async msg => warnings.push(msg), () => true);
  assert.deepEqual(sent, [jpeg, png]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /第 2 张图片无效/);
});

test('screenshot reply reports upload and reply errors', async () => {
  await assert.rejects(createImageReply({ create: async () => null }, { reply: async () => assert.fail() })('m2', png), /上传/);
  await assert.rejects(createImageReply({ create: async () => ({ image_key: 'img' }) },
    { reply: async () => ({ code: 3 }) })('m3', png), /回复/);
});

test('only validated turn-local screenshots are delivered; concurrent turns are isolated', async t => {
  const first = browserTurn('截图');
  const second = browserTurn('screenshot');
  t.after(() => { first.cleanup(); second.cleanup(); });
  const file = outputPath(first.prompt);
  const dir = path.dirname(file);
  assert.notEqual(dir, path.dirname(outputPath(second.prompt)));
  fs.writeFileSync(outputPath(second.prompt), png);
  fs.symlinkSync(outputPath(second.prompt), file);
  fs.writeFileSync(path.join(dir, '2.png'), 'not a png');
  fs.writeFileSync(path.join(dir, '3.png'), png);
  fs.writeFileSync(path.join(dir, '4.png'), png);
  const sent = [], warnings = [];
  await first.deliver(async data => { sent.push(data); }, async msg => warnings.push(msg), () => true);
  assert.deepEqual(sent, [png]);
  assert.equal(warnings.length, 2);
  first.cleanup();
  assert.ok(!fs.existsSync(dir));
  assert.ok(fs.existsSync(outputPath(second.prompt)));
});

for (const state of ['success', 'cancelled', 'revoked', 'failed', 'throw']) {
  test('browser turn cleans up after ' + state, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-images-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const replies = [], images = [], videos = [];
    let file, allowed = true;
    const bridge = new Bridge({ root, config: { project: { path: root, workspaceMode: 'project-directory' } },
      loadConfig: () => ({ feishu: { allowedUsers: allowed ? ['user'] : [] } }),
      send: async (_, text) => replies.push(text),
      sendVideo: async (id, data) => {
        if (state === 'failed') throw new Error('private SDK error');
        videos.push({ id, data });
      },
      sendImage: async (id, data) => {
        if (state === 'failed') throw new Error('private SDK error');
        images.push({ id, data });
      },
      agentFactory: async options => ({
        sessionId: 's1', close() {}, async cancel() {}, async setModel() {},
        async prompt(text) {
          file = outputPath(text);
          fs.writeFileSync(file, png);
          fs.writeFileSync(path.join(path.dirname(file), '1.mp4'), mp4);
          if (state === 'throw') throw new Error('failed turn');
          if (state === 'revoked') allowed = false;
          if (state === 'cancelled') bridge.dispatch({ id: 'm2', chat: 'chat', owner: 'user', thread: '', text: '/cancel' });
          options.onText('页面诊断');
          return { stopReason: 'end_turn' };
        },
      }),
    });
    bridge.handle({ sender: { sender_type: 'user', sender_id: { open_id: 'user' } },
      message: { message_id: 'm1', chat_id: 'chat', chat_type: 'p2p', message_type: 'text', content: '{"text":"请打开页面并截图，再发送视频"}' } });
    await Promise.all([...bridge.queues.values()].map(queue => queue.chain));
    assert.ok(file && !fs.existsSync(path.dirname(file)));
    assert.deepEqual(images, state === 'success' ? [{ id: 'm1', data: png }] : []);
    assert.deepEqual(videos, state === 'success' ? [{ id: 'm1', data: mp4 }] : []);
    if (state === 'failed') {
      assert.match(replies[2], /视频发送失败/);
      assert.equal(replies[0], '页面诊断');
      assert.match(replies[1], /im:resource:upload/);
      assert.doesNotMatch(replies[1], /private SDK/);
    }
  });
}

test('real Chromium captures a page after interaction and reports browser errors', {
  skip: process.env.FEISHU_BROWSER_TEST !== '1', timeout: 60_000,
}, async t => {
  const server = http.createServer((req, res) => {
    if (!req.url.startsWith('/demo')) { res.writeHead(503); res.end(); return; }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<title>Before</title><style>body{margin:0;height:1200px}</style><button onclick="activate()">详情</button>
      <a href="/next?secret=private">帮助</a><input value="secret=private">
      <script>function activate(){
        document.title='After';
        console.warn("render warning");
        fetch('/missing?secret=private').then(() => {
          document.body.innerHTML = '<h1>页面已加载</h1>';
          throw new Error('render exception');
        });
      }</script>`);
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const turn = browserTurn('请截图');
  t.after(() => turn.cleanup());
  const command = [path.join(BUILD_ROOT, 'bin/browser-debug.js'), 'http://127.0.0.1:' + address.port + '/demo?secret=private'];
  const second = path.join(path.dirname(outputPath(turn.prompt)), '2.png');
  const initial = await promisify(execFile)(process.execPath, [
    ...command, '--controls', '--full-page', '--output', second,
  ], { cwd: os.tmpdir(), timeout: 25_000 });
  assert.deepEqual(JSON.parse(initial.stdout).controls, ['button "详情"', 'link "帮助"']);
  assert.doesNotMatch(initial.stdout, /secret=private/);
  const result = await promisify(execFile)(process.execPath, [
    ...command,
    '--viewport', '390x844', '--click', 'role=button[name="详情"]', '--wait-for', 'h1', '--output', outputPath(turn.prompt),
  ], { cwd: os.tmpdir(), timeout: 50_000 });
  const report = JSON.parse(result.stdout);
  assert.equal(report.title, 'After');
  assert.equal(report.status, 200);
  assert.match(report.diagnostics.join(' '), /HTTP 503/);
  assert.match(report.diagnostics.join(' '), /render exception/);
  assert.match(report.diagnostics.join(' '), /render warning/);
  assert.doesNotMatch(result.stdout, /secret=private/);
  const images = [];
  await turn.deliver(async data => { images.push([data.readUInt32BE(16), data.readUInt32BE(20)]); },
    async reason => assert.fail(reason), () => true);
  assert.deepEqual(images, [[390, 844], [1440, 1200]]);
});

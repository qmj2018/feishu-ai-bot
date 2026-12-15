import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';

export const browserHelp = `node dist/bin/browser-debug.js <http(s) URL> [--viewport 1440x900]
  [--click <selector>]... [--wait-for <selector>] [--controls] [--full-page] [--output <file.png>]
每次使用独立的无登录态 Chromium。按顺序点击，等待目标可见，输出标题、HTTP 状态、控制台警告和错误、脚本异常及失败请求。--controls 列出页面按钮和链接等控件。指定 --output 时保存 PNG。`;

export function browserOptions(args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    viewport: { type: 'string', default: '1440x900' }, click: { type: 'string', multiple: true },
    controls: { type: 'boolean' }, 'wait-for': { type: 'string' }, 'full-page': { type: 'boolean' }, output: { type: 'string' },
  } });
  const url = URL.parse(positionals[0]);
  if (positionals.length !== 1 || !url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('请提供一个不含账号密码的 HTTP 或 HTTPS 页面地址');
  }
  const [width, height] = values.viewport.split('x').map(Number);
  if (!/^\d+x\d+$/.test(values.viewport) || width < 1 || width > 3840 || height < 1 || height > 3840) {
    throw new Error('视口格式示例为 1440x900，宽高上限均为 3840');
  }
  if (values.output !== undefined && !values.output.endsWith('.png')) throw new Error('截图文件须使用 .png 后缀');
  return { url, viewport: { width, height }, clicks: values.click || [], waitFor: values['wait-for'],
    controls: values.controls, fullPage: values['full-page'], output: values.output };
}

// Keep browser diagnostics bounded and omit credentials, query strings and fragments.
function pageAddress(value: string) {
  const url = URL.parse(value);
  return url && ['http:', 'https:'].includes(url.protocol) ? url.origin + url.pathname : '[resource]';
}

function browserEnvironment() {
  // On Linux without root access, the operator can unpack missing shared libraries here.
  const libs = path.join(os.homedir(), '.cache', 'feishu-ai-bot', 'chromium-libs', 'lib');
  if (process.platform !== 'linux' || !fs.existsSync(libs)) return process.env;
  return { ...process.env, LD_LIBRARY_PATH: [libs, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') };
}

export async function debugPage(options: ReturnType<typeof browserOptions>) {
  const browser = await chromium.launch({ timeout: 15_000, env: browserEnvironment() }).catch(() => {
    throw new Error('Chromium 启动失败。请在 feishu-ai-bot 目录运行 npm run browser:install，并检查系统依赖。');
  });
  try {
    const page = await browser.newPage({ viewport: options.viewport, acceptDownloads: false });
    page.setDefaultTimeout(10_000);
    const diagnostics: string[] = [];
    const record = (type: string, message: string) => {
      if (diagnostics.length < 30) {
        const text = message.replace(/https?:\/\/[^\s"']+/gi, pageAddress)
          .replace(/((?:authorization|cookie|password|token|secret|api[_-]?key)\s*[:=]\s*).*/gi, '$1[redacted]');
        diagnostics.push(type + ' ' + text.slice(0, 400));
      }
    };
    page.on('console', message => {
      if (['warning', 'error'].includes(message.type())) record(message.type(), message.text());
    });
    page.on('pageerror', error => record('pageerror', error.message));
    page.on('requestfailed', req => record('requestfailed', req.method() + ' ' + pageAddress(req.url()) + ' ' + req.failure()?.errorText));
    page.on('response', response => {
      if (response.status() >= 400) record('HTTP ' + response.status(), pageAddress(response.url()));
    });
    const response = await page.goto(options.url.href, { waitUntil: 'load', timeout: 30_000 });
    for (const selector of options.clicks) await page.locator(selector).click();
    if (options.waitFor) await page.locator(options.waitFor).waitFor({ state: 'visible' });
    // Return accessible names only. Omit link targets, form values and page text.
    const controls = options.controls ? (await page.ariaSnapshot()).split('\n')
      .map(line => /^\s*- ((?:button|link|tab|menuitem|checkbox|radio|switch) "(?:[^"\\]|\\.)*")/.exec(line)?.[1])
      .filter((name): name is string => !!name).slice(0, 60).map(name => name.slice(0, 120)) : undefined;
    if (options.output) {
      if (options.fullPage) {
        const extent = await page.evaluate<number>(`Math.max(
          document.documentElement.scrollWidth, document.documentElement.scrollHeight,
          document.body?.scrollWidth || 0, document.body?.scrollHeight || 0
        )`);
        if (extent > 12000) throw new Error('页面过长，请改用视口截图');
      }
      const png = await page.screenshot({ fullPage: options.fullPage, animations: 'disabled', timeout: 15_000 });
      fs.writeFileSync(options.output, png, { mode: 0o600, flag: 'wx' });
    }
    return { title: await page.title(), url: pageAddress(page.url()), status: response?.status(),
      viewport: options.viewport, controls, diagnostics, screenshot: options.output };
  } finally {
    await browser.close();
  }
}

#!/usr/bin/env node
/**
 * browser_probe.mjs — 临时开发工具：无头 Chrome + CDP 探测 B 站页面
 * 用于验证扩展内容脚本在真实页面上的行为（卡片识别、滚动加载、过滤）。
 *
 * 用法：
 *   node scripts/browser_probe.mjs --url "https://www.bilibili.com/" \
 *       --extension "E:/desktop/Trae/Bilibili插件/extension" \
 *       --scroll 5 --eval "document.querySelectorAll('.feed-card').length"
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const CHROME = process.env.CHROME_PATH
  || 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9333 + Math.floor(Math.random() * 500);

function parseArgs(argv) {
  const args = { url: 'https://www.bilibili.com/', scroll: 0, eval: [], waitMs: 4000, preInject: '', inject: '' };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url') args.url = argv[++i];
    else if (a === '--extension') args.extension = argv[++i];
    else if (a === '--scroll') args.scroll = Number(argv[++i]);
    else if (a === '--eval') args.eval.push(argv[++i]);
    else if (a === '--eval-file') args.eval.push(readFileSync(argv[++i], 'utf8'));
    else if (a === '--wait') args.waitMs = Number(argv[++i]);
    else if (a === '--pre-inject-file') args.preInject = readFileSync(argv[++i], 'utf8');
    else if (a === '--inject-file') args.inject = readFileSync(argv[++i], 'utf8');
  }
  return args;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  const consoleLogs = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    } else if (msg.method === 'Runtime.consoleAPICalled') {
      const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
      consoleLogs.push(`[console.${msg.params.type}] ${text}`);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  return { ws, send, consoleLogs };
}

async function evaluate(c, expression) {
  const r = await c.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true
  });
  if (r.exceptionDetails) {
    return { error: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
  }
  return r.result?.value;
}

async function main() {
  const args = parseArgs(process.argv);
  const profile = mkdtempSync(path.join(tmpdir(), 'bcrf_probe_'));
  const chromeArgs = [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${PORT}`,
    '--window-size=1440,2400'
  ];
  if (args.extension) {
    chromeArgs.push(`--load-extension=${args.extension}`);
    chromeArgs.push(`--disable-extensions-except=${args.extension}`);
  }
  const chrome = spawn(CHROME, chromeArgs, { stdio: 'ignore' });
  try {
    // 等待调试端口就绪
    let list = null;
    for (let i = 0; i < 40; i++) {
      try {
        list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
        break;
      } catch { await sleep(500); }
    }
    if (!list) throw new Error('Chrome 调试端口未就绪');

    // 打开目标页面
    const target = await (await fetch(
      `http://127.0.0.1:${PORT}/json/new?${encodeURIComponent('about:blank')}`,
      { method: 'PUT' }
    )).json();
    const c = await cdp(target.webSocketDebuggerUrl);
    await c.send('Page.enable');
    await c.send('Runtime.enable');
    if (args.preInject) {
      await c.send('Page.addScriptToEvaluateOnNewDocument', { source: args.preInject });
    }
    await c.send('Page.navigate', { url: args.url });
    await sleep(args.waitMs);

    if (args.inject) {
      const r = await evaluate(c, args.inject);
      console.log('inject:', JSON.stringify(r));
      await sleep(1500);
    }

    for (let i = 0; i <= args.scroll; i++) {
      if (i > 0) {
        await evaluate(c, 'window.scrollTo(0, document.body.scrollHeight)');
        await sleep(2500);
      }
      console.log(`\n===== 第 ${i} 次（滚动 ${i} 次后）=====`);
      for (const expr of args.eval) {
        const v = await evaluate(c, expr);
        console.log(JSON.stringify(v, null, 2));
      }
    }

    if (c.consoleLogs.length) {
      console.log('\n===== 控制台日志 =====');
      for (const l of c.consoleLogs.slice(-40)) console.log(l);
    }
    c.ws.close();
  } finally {
    chrome.kill();
    await sleep(800);
    rmSync(profile, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exit(1); });

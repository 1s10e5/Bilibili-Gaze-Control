#!/usr/bin/env node
/**
 * probe_channel.mjs — 无头 Chrome 打开 B 站分区页（如 /c/knowledge/），
 * 抓取视频列表接口与页面内嵌数据，确认分区来源的正确取法。
 * 用法：node scripts/probe_channel.mjs [slug]
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const SLUG = process.argv[2] || 'knowledge';
const CHROME = process.env.CHROME_PATH
  || 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9600 + Math.floor(Math.random() * 200);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    } else if (msg.method) events.push(msg);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  return { ws, send, events };
}

const profile = mkdtempSync(path.join(tmpdir(), 'bcrf_chn_'));
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--user-data-dir=${profile}`,
  `--remote-debugging-port=${PORT}`,
  '--window-size=1440,2400'
], { stdio: 'ignore' });

try {
  let list = null;
  for (let i = 0; i < 40; i++) {
    try { list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); break; }
    catch { await sleep(500); }
  }
  if (!list) throw new Error('Chrome 调试端口未就绪');
  const target = await (await fetch(
    `http://127.0.0.1:${PORT}/json/new?${encodeURIComponent('about:blank')}`,
    { method: 'PUT' }
  )).json();
  const c = await cdp(target.webSocketDebuggerUrl);
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  await c.send('Network.enable');
  await c.send('Page.navigate', { url: `https://www.bilibili.com/c/${SLUG}/` });
  await sleep(9000);
  await c.send('Runtime.evaluate', { expression: 'window.scrollTo(0, 1200)', returnByValue: true });
  await sleep(4000);

  const reqs = c.events.filter((e) => e.method === 'Network.requestWillBeSent')
    .map((e) => e.params.request.url)
    .filter((u) => /region|dynamic|channel|archive|popular/i.test(u) && !/data\.bilibili\.com\/log/.test(u) && !/\.(js|css|png|svg|jpg)/i.test(u));
  console.log('===== 分区页数据请求 =====');
  for (const u of [...new Set(reqs)]) console.log(u.slice(0, 220));

  const dom = await c.send('Runtime.evaluate', {
    expression: `(() => {
      const init = window.__INITIAL_STATE__ || {};
      const keys = Object.keys(init);
      let bvs = [...document.querySelectorAll('a[href*="/video/BV"]')].map(a => (a.href.match(/BV[0-9A-Za-z]+/) || [])[0]).filter(Boolean);
      return {
        url: location.href,
        initKeys: keys.slice(0, 30),
        bvs: [...new Set(bvs)].slice(0, 10),
        bvCount: new Set(bvs).size
      };
    })()`,
    returnByValue: true
  });
  console.log('===== DOM / INITIAL_STATE =====');
  console.log(JSON.stringify(dom.result && dom.result.value, null, 2));
  c.ws.close();
} finally {
  chrome.kill();
  await sleep(800);
  rmSync(profile, { recursive: true, force: true });
}

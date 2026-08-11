#!/usr/bin/env node
/**
 * probe_content_error.mjs — 在真实 B 站视频页注入真实 content-main.js + content.js
 * （mock chrome 运行时），滚动评论区并收集控制台/异常，验证 insertBefore NotFoundError 是否修复。
 *
 * 用法：node scripts/probe_content_error.mjs [bvid]
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BVID = process.argv[2] || 'BV1PwBuBtEZo';
const CHROME = process.env.CHROME_PATH
  || 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9700 + Math.floor(Math.random() * 200);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MOCK = `
(() => {
  window.__bcrErrors = [];
  const respond = (msg) => {
    switch (msg.type) {
      case 'GET_FILTER_STATE': return { ok: true, settings: { enabled: true }, stats: {} };
      case 'MATCH_VIDEO_SPACE': return { ok: true, space: { id: 'default', name: '默认空间' }, matched: false, keyword: '' };
      case 'QUERY_COMMENTS': return { ok: true, comments: {} };
      case 'QUERY_USERS': return { ok: true, users: {} };
      case 'GET_TAGS': return { ok: true, tags: [] };
      case 'GET_OR_CREATE_ANON_ID': return { ok: true, uid: 'anon_probe' };
      case 'SET_CURRENT_USER': return { ok: true };
      default: return { ok: true };
    }
  };
  window.chrome = {
    runtime: {
      sendMessage: (msg, cb) => { try { cb(respond(msg)); } catch (e) { cb({ error: String(e) }); } },
      lastError: null
    },
    storage: { onChanged: { addListener: () => {} } }
  };
  const _observe = MutationObserver.prototype.observe;
  MutationObserver.prototype.observe = function (target, opts) {
    if (!(target instanceof Node)) {
      window.__bcrErrors.push('observe-non-node: ' + (target === null ? 'null' : typeof target) +
        ' nodeType=' + (target && target.nodeType) + ' tag=' + (target && target.tagName) +
        ' cls=' + (target && target.className));
    }
    return _observe.call(this, target, opts);
  };
  window.addEventListener('error', (e) => {
    window.__bcrErrors.push(String(e.message || '') + ' || ' + String((e.error && e.error.stack) || ''));
  });
  window.addEventListener('unhandledrejection', (e) => {
    window.__bcrErrors.push('rejection: ' + String((e.reason && (e.reason.stack || e.reason.message)) || e.reason));
  });
  return 'mock ready';
})()
`;

const CM_MAIN = readFileSync(path.join(root, 'extension/content/content-main.js'), 'utf8');
const CM_ISO = readFileSync(path.join(root, 'extension/content/content.js'), 'utf8');

async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  return { ws, send };
}

const profile = mkdtempSync(path.join(tmpdir(), 'bcrf_err_'));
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
  await c.send('Page.addScriptToEvaluateOnNewDocument', { source: MOCK });
  await c.send('Page.addScriptToEvaluateOnNewDocument', { source: CM_MAIN });
  await c.send('Page.addScriptToEvaluateOnNewDocument', { source: CM_ISO });
  await c.send('Page.navigate', { url: `https://www.bilibili.com/video/${BVID}` });
  await sleep(9000);

  // 滚动到评论区并反复滚动，触发多次渲染/重渲染
  for (let i = 0; i < 4; i++) {
    await c.send('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector('bili-comments') || document.querySelector('#commentapp');
        if (el) el.scrollIntoView({ behavior: 'instant', block: 'center' });
        window.scrollBy(0, 600);
        return true;
      })()`,
      returnByValue: true
    });
    await sleep(3500);
  }

  const r = await c.send('Runtime.evaluate', {
    expression: `JSON.stringify({
      errors: window.__bcrErrors || [],
      comments: document.querySelector('bili-comments') ? !!document.querySelector('bili-comments').shadowRoot : false,
      feed: (() => { const h = document.querySelector('bili-comments'); return h && h.shadowRoot ? !!h.shadowRoot.querySelector('#feed') : false; })(),
      bars: (() => { const h = document.querySelector('bili-comments'); return h && h.shadowRoot ? h.shadowRoot.querySelectorAll('.bcr-space-bar').length : 0; })(),
      plusBtns: (() => { const h = document.querySelector('bili-comments'); return h && h.shadowRoot ? h.shadowRoot.querySelectorAll('.bcr-plus-btn').length : 0; })()
    })`,
    returnByValue: true
  });
  const out = JSON.parse(r.result.value);
  console.log(JSON.stringify(out, null, 2));
  const nf = out.errors.filter((e) => /NotFoundError|insertBefore/i.test(e)).length;
  console.log('NotFoundError 复现：', nf, '条');
  console.log('测试结果：', out.errors.length === 0 ? 'PASS（无未捕获错误）' : 'FAIL');
  c.ws.close();
} finally {
  chrome.kill();
  await sleep(800);
  rmSync(profile, { recursive: true, force: true });
}

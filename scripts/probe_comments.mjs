#!/usr/bin/env node
/**
 * probe_comments.mjs — 临时开发工具：打开 B 站视频页，抓取评论接口的请求/响应，
 * 确认当前 B 站 Web 端评论区真实使用的 API（端点、参数、分页）。
 *
 * 用法：node scripts/probe_comments.mjs [bvid]
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const BVID = process.argv[2] || 'BV1PwBuBtEZo';
const CHROME = process.env.CHROME_PATH
  || 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9400 + Math.floor(Math.random() * 300);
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
    } else if (msg.method) {
      events.push(msg);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  return { ws, send, events };
}

async function main() {
  const profile = mkdtempSync(path.join(tmpdir(), 'bcrf_cmt_'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${PORT}`,
    '--window-size=1440,2400'
  ], { stdio: 'ignore' });

  try {
    let list = null;
    for (let i = 0; i < 40; i++) {
      try {
        list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
        break;
      } catch { await sleep(500); }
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

    c.events.length = 0;
    await c.send('Page.navigate', { url: `https://www.bilibili.com/video/${BVID}` });

    await sleep(7000);
    // 找评论区容器并滚动到它
    const findCmt = await c.send('Runtime.evaluate', {
      expression: `(() => {
        const cands = ['bili-comments', '#commentapp', '.comment-container', '#comment', '[class*="comment"]'];
        for (const sel of cands) {
          const el = document.querySelector(sel);
          if (el) return { sel, found: true, html: el.outerHTML.slice(0, 200) };
        }
        const hasFeed = !!document.querySelector('#feed');
        return { sel: '', found: false, hasFeed };
      })()`,
      returnByValue: true
    });
    console.log('===== 评论区容器 =====');
    console.log(JSON.stringify(findCmt.result && findCmt.result.value, null, 2));

    // 滚动到评论区
    await c.send('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector('bili-comments') || document.querySelector('#commentapp') || document.querySelector('.comment-container');
        if (el) el.scrollIntoView({ behavior: 'instant', block: 'center' });
        window.scrollBy(0, 600);
        return !!el;
      })()`,
      returnByValue: true
    });
    await sleep(8000);
    await c.send('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector('bili-comments') || document.querySelector('#commentapp') || document.querySelector('.comment-container');
        if (el) el.scrollIntoView({ behavior: 'instant', block: 'center' });
        window.scrollBy(0, 800);
        return !!el;
      })()`,
      returnByValue: true
    });
    await sleep(8000);

    const replyReqs = c.events.filter((e) =>
      e.method === 'Network.requestWillBeSent' &&
      !/data\.bilibili\.com\/log/.test(e.params.request.url) &&
      /\/reply|\/comment|reply\/main|reply\/wbi/i.test(e.params.request.url)
    );
    console.log('===== 评论相关请求 =====');
    for (const ev of replyReqs) {
      const req = ev.params.request;
      console.log(req.method, req.url);
    }

    // 抓取 API 响应体（仅取 x/v2/reply* 接口，去掉 JS/CSS）
    for (const ev of replyReqs) {
      if (!/api\.bilibili\.com\/x\/v2\/reply/.test(ev.params.request.url)) continue;
      try {
        const body = await c.send('Network.getResponseBody', { requestId: ev.params.requestId });
        const url = ev.params.request.url;
        let parsed = null;
        try { parsed = JSON.parse(body.body); } catch { /* 非 JSON */ }
        if (parsed) {
          const d = parsed.data || {};
          const replies = d.replies || [];
          const top = d.top_replies || [];
          console.log(`\n----- 响应 ${url.split('?')[0]} -----`);
          console.log(JSON.stringify({
            code: parsed.code,
            message: parsed.message,
            replies: replies.length,
            top: top.length,
            cursor: d.cursor,
            ctimes: replies.map(r => r.ctime),
            first: replies[0] ? { rpid: replies[0].rpid, uname: replies[0].member && replies[0].member.uname, msg: (replies[0].content && replies[0].content.message || '').slice(0, 30) } : null
          }, null, 2));
        } else {
          console.log(`\n----- 响应 ${url} -----`);
          console.log(String(body.body || '').slice(0, 500));
        }
      } catch (e) { /* 响应可能未加载完成 */ }
    }

    // DOM 里的评论数量与结构
    const dom = await c.send('Runtime.evaluate', {
      expression: `(() => {
        const cmt = document.querySelector('bili-comments');
        const shadow = cmt && cmt.shadowRoot;
        const items = shadow ? shadow.querySelectorAll('bili-comment-renderer, bili-comment-thread-renderer, .reply-item') : [];
        const texts = [...items].slice(0, 8).map(el => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').slice(0, 80));
        return {
          url: location.href,
          hasShadow: !!shadow,
          roots: items.length,
          samples: texts
        };
      })()`,
      returnByValue: true
    });
    console.log('\n===== DOM =====');
    console.log(JSON.stringify(dom.result && dom.result.value, null, 2));
    c.ws.close();
  } finally {
    chrome.kill();
    await sleep(800);
    rmSync(profile, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exit(1); });

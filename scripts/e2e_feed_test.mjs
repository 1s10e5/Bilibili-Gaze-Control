#!/usr/bin/env node
/**
 * e2e_feed_test.mjs — 无头 Chrome 端到端验证 feed.js / feed-main.js
 * 无头模式不支持加载扩展，这里用 CDP 注入 mock chrome 接口 + 真实脚本，
 * 验证：卡片识别、滚动加载、观察/过滤模式、静默隐藏、统计与控制条。
 *
 * 用法：node scripts/e2e_feed_test.mjs
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CHROME = process.env.CHROME_PATH
  || 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9800 + Math.floor(Math.random() * 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connect(wsUrl) {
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

async function evaluate(c, expression) {
  const r = await c.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    return { error: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
  }
  return r.result?.value;
}

function mockAndBootstrap() {
  return `
(() => {
  // ---- mock chrome 接口（内存实现）----
  const store = {
    bcrf_settings: {
      enabled: false, // 默认关闭
      observationMode: true,
      hideAds: true,
      hideBlockedCreators: true,
      hideRejectedTags: true,
      rejectTags: ['娱乐', '搞笑', '直播', '营销', '明星', '短剧', '游戏'],
      blockedCreators: [],
      videoTags: {}
    },
    bcrf_stats: {
      date: new Date().toISOString().slice(0, 10),
      discovered: 0, hidden: 0, hiddenByCreator: 0, hiddenByTag: 0,
      hiddenByAd: 0, kept: 0, manualHidden: 0, totalDiscovered: 0, totalHidden: 0
    },
    bcrf_log: []
  };
  const listeners = [];
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const storageLocal = {
    get: async (key) => {
      if (Array.isArray(key)) {
        const out = {};
        for (const k of key) out[k] = clone(store[k]);
        return out;
      }
      if (typeof key === 'string') return { [key]: clone(store[key]) };
      const out = {};
      for (const [k, v] of Object.entries(store)) out[k] = clone(v);
      return out;
    },
    set: async (obj) => {
      const changed = {};
      for (const [k, v] of Object.entries(obj)) {
        const oldValue = clone(store[k]);
        const newValue = clone(v);
        if (JSON.stringify(oldValue) !== JSON.stringify(newValue)) changed[k] = { oldValue, newValue };
        store[k] = newValue;
      }
      for (const fn of listeners) fn(changed, 'local');
    }
  };

  const applyEvents = (events) => {
    const s = store.bcrf_stats;
    const log = store.bcrf_log;
    for (const ev of events) {
      if (!ev || !ev.action) continue;
      s.discovered++; s.totalDiscovered++;
      const reasons = Array.isArray(ev.reasons) ? ev.reasons : [];
      if (ev.action === 'hidden') {
        s.hidden++; s.totalHidden++;
        if (reasons.includes('creator')) s.hiddenByCreator++;
        if (reasons.includes('tag')) s.hiddenByTag++;
        if (reasons.includes('ad')) s.hiddenByAd++;
        if (reasons.includes('manual')) s.manualHidden++;
      } else {
        s.kept++;
      }
      log.unshift({ time: Date.now(), bvid: ev.bvid || '', title: ev.title || '', creatorMid: ev.creatorMid || '', creatorName: ev.creatorName || '', reasons, action: ev.action });
    }
    if (log.length > 300) log.length = 300;
  };

  const handle = (msg) => {
    switch (msg.type) {
      case 'GET_FILTER_STATE': return { ok: true, settings: store.bcrf_settings, stats: store.bcrf_stats };
      case 'UPDATE_FILTER_SETTINGS': {
        Object.assign(store.bcrf_settings, msg.patch || {});
        return { ok: true, settings: store.bcrf_settings };
      }
      case 'ADD_REJECT_TAG': {
        const t = String(msg.tag || '').trim();
        if (t && !store.bcrf_settings.rejectTags.includes(t)) store.bcrf_settings.rejectTags.push(t);
        return { ok: true, settings: store.bcrf_settings };
      }
      case 'REMOVE_REJECT_TAG': {
        store.bcrf_settings.rejectTags = store.bcrf_settings.rejectTags.filter((t) => t !== String(msg.tag || ''));
        return { ok: true, settings: store.bcrf_settings };
      }
      case 'ADD_BLOCKED_CREATOR': {
        const mid = String(msg.mid || '').trim();
        if (mid && !store.bcrf_settings.blockedCreators.some((c) => String(c.mid) === mid)) {
          store.bcrf_settings.blockedCreators.push({ mid, name: String(msg.name || ''), reason: String(msg.reason || ''), createdAt: Date.now() });
        }
        return { ok: true, existed: false, settings: store.bcrf_settings };
      }
      case 'REMOVE_BLOCKED_CREATOR': {
        const mid = String(msg.mid || '');
        store.bcrf_settings.blockedCreators = store.bcrf_settings.blockedCreators.filter((c) => String(c.mid) !== mid);
        return { ok: true, settings: store.bcrf_settings };
      }
      case 'SET_VIDEO_TAG': {
        const bvid = String(msg.bvid || '').trim().toUpperCase();
        const tag = String(msg.tag || '').trim();
        const cur = store.bcrf_settings.videoTags[bvid] || { tags: [], updatedAt: 0 };
        const set = new Set(cur.tags);
        if (msg.action === 'remove') set.delete(tag); else set.add(tag);
        if (set.size) store.bcrf_settings.videoTags[bvid] = { tags: [...set], updatedAt: Date.now() };
        else delete store.bcrf_settings.videoTags[bvid];
        return { ok: true, settings: store.bcrf_settings };
      }
      case 'RECORD_FILTER_EVENTS': {
        applyEvents(msg.events || []);
        return { ok: true, stats: store.bcrf_stats };
      }
      case 'GET_FILTER_LOG': return { ok: true, log: store.bcrf_log.slice(0, 100) };
      case 'SAVE_VIDEO_NATIVE_TAGS': {
        if (!window.__e2eSavedTags) window.__e2eSavedTags = {};
        window.__e2eSavedTags[String(msg.bvid || '')] = msg.tags || [];
        return { ok: true };
      }
      case 'OPEN_OPTIONS_PAGE': return { ok: true };
      default: return { error: 'unknown ' + msg.type };
    }
  };

  window.chrome = {
    runtime: {
      sendMessage: (msg, cb) => {
        try { cb(handle(msg)); } catch (e) { cb({ error: String(e) }); }
      },
      lastError: null,
      openOptionsPage: () => {}
    },
    storage: { local: storageLocal, onChanged: { addListener: (fn) => listeners.push(fn) } }
  };
  return 'mock ready';
})();
`;
}

async function main() {
  const profile = mkdtempSync(path.join(tmpdir(), 'bcrf_e2e_'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, '--window-size=1440,2400'
  ], { stdio: 'ignore' });
  try {
    let list = null;
    for (let i = 0; i < 40; i++) {
      try { list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); break; }
      catch { await sleep(500); }
    }
    if (!list) throw new Error('调试端口未就绪');
    const target = await (await fetch(
      `http://127.0.0.1:${PORT}/json/new?${encodeURIComponent('https://www.bilibili.com/')}`,
      { method: 'PUT' }
    )).json();
    const c = await connect(target.webSocketDebuggerUrl);
    await c.send('Page.enable');
    await c.send('Runtime.enable');
    await sleep(8000);

    const feedMain = readFileSync(path.join(ROOT, 'extension/content/feed-main.js'), 'utf8');
    const feed = readFileSync(path.join(ROOT, 'extension/content/feed.js'), 'utf8');

    await evaluate(c, mockAndBootstrap());
    const rMain = await evaluate(c, feedMain);
    const rFeed = await evaluate(c, 'try { ' + feed + '\n} catch (e) { window.__bcrLastErr = String((e && e.stack) || e); throw e; }');
    console.log('inject main:', JSON.stringify(rMain));
    console.log('inject feed:', JSON.stringify(rFeed));
    await sleep(4000);

    const stateExpr = `(() => ({
      edge: document.querySelector('.bcrf-edge') ? document.querySelector('.bcrf-edge').innerText : null,
      edgeTab: document.querySelector('.bcrf-edge-tab') ? document.querySelector('.bcrf-edge-tab').textContent : null,
      feedLoaded: !!window.__bcrFeedLoaded,
      stamped: document.querySelectorAll('[data-bcrf-bvid]').length,
      wouldHide: document.querySelectorAll('.bcrf-would-chip').length,
      actions: document.querySelectorAll('.bcrf-actions').length,
      hidden: document.querySelectorAll('[data-bcrf-hidden]').length,
      stats: window.chrome.storage.local._stats ? null : null
    }))()`;

    const errInfo = await evaluate(c, `(() => { const w = window; return { feedLoaded: !!w.__bcrFeedLoaded, bridgeLoaded: !!w.__bcrFeedBridgeLoaded, lastErr: w.__bcrLastErr || null }; })()`);
    console.log('errInfo:', JSON.stringify(errInfo));

    const dump = async (label) => {
      const st = await evaluate(c, `(() => { const p = new Promise((res) => { window.chrome.storage.local.get(null).then((s) => res({ stats: s.bcrf_stats, settings: s.bcrf_settings })); }); return p; })()`);
      const dom = await evaluate(c, stateExpr);
      console.log('===== ' + label + ' =====');
      console.log(JSON.stringify({ dom, stats: st && st.stats }, null, 2));
    };

    await dump('初始（默认关闭）');

    // 开启功能（默认观察模式）
    await evaluate(c, `window.chrome.storage.local.get(null).then((s) => { const st = s.bcrf_settings; st.enabled = true; return window.chrome.storage.local.set({ bcrf_settings: st }); })`);
    await sleep(4000);
    await dump('开启后（观察模式）');

    // 切换为过滤模式
    await evaluate(c, `window.chrome.storage.local.get(null).then((s) => { const st = s.bcrf_settings; st.observationMode = false; return window.chrome.storage.local.set({ bcrf_settings: st }); })`);
    await sleep(4000);
    await dump('过滤模式（未滚动）');

    for (let i = 1; i <= 3; i++) {
      await evaluate(c, 'window.scrollTo(0, document.body.scrollHeight)');
      await sleep(3000);
      await dump('滚动 ' + i + ' 次后（过滤模式）');
    }

    c.ws.close();
  } finally {
    chrome.kill();
    await sleep(800);
    rmSync(profile, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exit(1); });

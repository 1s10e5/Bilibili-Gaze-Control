#!/usr/bin/env node
/**
 * test_ai_task_lifecycle.mjs — AI 刷视频任务（Auto Browse v0.3）生命周期测试
 *
 * 用 VM 加载真实 background.js，stub chrome.storage / IndexedDB / AICore（无网络、无 API 消耗）。
 * 验证：分区解析（分区页来源）→ 扫描模式跳过无 AI 字幕 → 空间黑名单/UP黑名单 →
 * 数量限制 → 任务持久化与删除。
 *
 * 用法：node scripts/test_ai_task_lifecycle.mjs
 */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/* ---------- stub chrome ---------- */
const storage = {};
let msgListener = null;
globalThis.chrome = {
  storage: {
    local: {
      get: async (key) => {
        if (Array.isArray(key)) { const o = {}; for (const k of key) o[k] = storage[k]; return o; }
        if (typeof key === 'string') return { [key]: storage[key] };
        return { ...storage };
      },
      set: async (obj) => { Object.assign(storage, obj); }
    }
  },
  runtime: {
    onMessage: { addListener: (fn) => { msgListener = fn; } },
    openOptionsPage: () => {},
    getURL: (p) => p
  },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  tabs: { create: async () => {} }
};

/* ---------- stub IndexedDB ---------- */
function makeFakeIDB() {
  const stores = new Map();
  const keyPathOf = {
    users: 'user_id', comments: 'comment_id', tags: 'tag_id',
    records: 'record_id', challenges: 'challenge_id', ai_analyses: 'analysis_id'
  };
  for (const n of Object.keys(keyPathOf)) stores.set(n, { data: new Map(), keyPath: keyPathOf[n], indexes: new Map() });
  const db = {
    objectStoreNames: { contains: (n) => stores.has(n) },
    createObjectStore: (n, opts) => {
      const st = { data: new Map(), keyPath: opts.keyPath, indexes: new Map() };
      stores.set(n, st);
      return { createIndex: (name) => { st.indexes.set(name, new Map()); } };
    },
    transaction: (storeName) => {
      const t = { oncomplete: null, onerror: null, onabort: null, error: null };
      const mkReq = (result) => {
        const req = { onsuccess: null, onerror: null, result: undefined, error: null };
        setTimeout(() => {
          req.result = result;
          if (req.onsuccess) req.onsuccess();
          if (t.oncomplete) t.oncomplete();
        }, 0);
        return req;
      };
      t.objectStore = (name) => {
        const s = stores.get(name);
        return {
          get: (key) => mkReq(s.data.get(String(key))),
          getAll: () => mkReq([...s.data.values()]),
          index: (idxName) => ({
            getAll: (val) => mkReq([...s.data.values()].filter((v) => String(v[idxName]) === String(val)))
          }),
          put: (v) => { s.data.set(String(v[s.keyPath]), v); return mkReq(v); },
          delete: (key) => { s.data.delete(String(key)); return mkReq(undefined); }
        };
      };
      return t;
    }
  };
  return { open: () => {
    const req = { onupgradeneeded: null, onsuccess: null, onerror: null, result: null, error: null };
    setTimeout(() => { req.result = db; if (req.onsuccess) req.onsuccess({ target: { result: db } }); }, 0);
    return req;
  } };
}
globalThis.indexedDB = makeFakeIDB();

/* ---------- 加载 background.js ---------- */
globalThis.importScripts = (p) => {
  if (String(p).endsWith('ai-core.js')) {
    vm.runInThisContext(readFileSync(path.join(root, 'extension/ai/ai-core.js'), 'utf8'));
  }
};
vm.runInThisContext(readFileSync(path.join(root, 'extension/background.js'), 'utf8'));

/* ---------- stub AICore ---------- */
const fakeByBvid = {
  BV1: { tname: '知识', mid: '1', sub: true },
  BV2: { tname: '科技数码', mid: '2', sub: true },
  BV5: { tname: '知识', mid: '5', sub: true },
  BV6: { tname: '知识', mid: '6', sub: true },
  BV7: { tname: '知识', mid: '7', sub: true },
  BV8: { tname: '知识', mid: '8', sub: false }
};
const recQueue = [];
const chQueue = [];
let chCalls = 0;
globalThis.AICore.createBiliClient = () => ({
  getRecommendations: async () => (recQueue.length ? recQueue.shift() : []).map((b) => ({ bvid: b, title: '推荐' + b })),
  getChannelVideos: async () => {
    chCalls++;
    return (chQueue.length ? chQueue.shift() : []).map((b) => ({ bvid: b, title: '分区' + b }));
  },
  getVideoInfo: async (bvid) => {
    const f = fakeByBvid[bvid] || { tname: '知识', mid: '0', sub: true };
    return {
      bvid, aid: '9' + bvid, title: '标题' + bvid, desc: '',
      tname: f.tname, owner: { mid: f.mid, name: 'UP' + bvid },
      pages: [{ page: 1, part: 'P1', cid: '1', duration: 60 }], stat: {}, pubdate: 0, ctime: 0
    };
  },
  getVideoTags: async () => ['编程'],
  getAiSubtitle: async (bvid) => {
    const f = fakeByBvid[bvid] || { sub: true };
    return f.sub ? { ok: true, lan: 'ai-zh', lines: ['字幕'], error: '' } : { ok: false, error: '无字幕' };
  },
  fetchComments: async () => []
});
globalThis.AICore.runAnalysis = async (o) => ({
  ok: true,
  promptVersion: 'comment_analyzer_v1',
  video: { title: '标题', owner: { mid: '1', name: 'UP' } },
  part: { page: 1, part: 'P1', cid: '1' },
  tags: ['编程'],
  comments: o.analyzeComments ? [{ rpid: '1' }] : [],
  allCommentCount: o.analyzeComments ? 1 : 0,
  analysis: {
    prompt_version: 'comment_analyzer_v1',
    video_analysis: { summary: '测试', category: '编程教程', is_relevant_to_space: true, relevance_score: 1, reason: 'r' },
    comment_analysis: o.analyzeComments ? [{ rpid: '1', tags: [{ name: '正确的', confidence: 0.9 }] }] : [],
    task_action: { action: 'stop', reason: '' }
  },
  usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
  chunkCount: 1,
  errors: [],
  subtitle: { ok: true, error: '' },
  space: o.space || { id: 'default' }
});

const call = (msg) => new Promise((resolve) => msgListener(msg, {}, resolve));

/* ---------- 场景 ---------- */
const results = {};

// 空间：匹配词 编程，视频黑名单 BV6，UP 黑名单 mid=5
await call({ type: 'SAVE_SPACE', space: {
  id: 's1', name: '编程空间', icon: '◇',
  includedKeywords: ['编程'], excludedKeywords: [],
  videoBlacklist: [{ bvid: 'BV6', name: '黑名单视频' }],
  creatorBlacklist: [{ mid: '5', name: '黑名单UP' }],
  sortWeights: { commentQuality: 40, commenterReputation: 35, communityFeedback: 15, time: 10 }
} });

// 分区解析：中文名 / 网址 slug / 非法输入
const r1 = await call({ type: 'AI_TASK_CREATE', spaceId: 's1', partition: '知识', maxVideos: 2, analyzeComments: false });
results.channelZh = r1.task && r1.task.channel;
const r2 = await call({ type: 'AI_TASK_CREATE', spaceId: 's1', partition: 'https://www.bilibili.com/c/tech/', maxVideos: 1, analyzeComments: true });
results.channelUrl = r2.task && r2.task.channel;
const r3 = await call({ type: 'AI_TASK_CREATE', spaceId: 's1', partition: '不存在的分区xyz', maxVideos: 1, analyzeComments: true });
results.channelBad = r3.task && r3.task.channel;
await call({ type: 'AI_TASK_DELETE', taskId: r2.task.task_id });
await call({ type: 'AI_TASK_DELETE', taskId: r3.task.task_id });

// 场景 A：分区任务（知识频道）+ 扫描模式（不分析评论）：无 AI 字幕的视频跳过
chQueue.push(['BV1', 'BV8']);
const tA = r1.task.task_id;
await call({ type: 'AI_TASK_START', taskId: tA });
for (let i = 0; i < 6; i++) {
  const s = await call({ type: 'AI_TASK_STEP', taskId: tA });
  if (s.task && s.task.status === 'done') break;
}
const ta = (await call({ type: 'AI_TASK_GET', taskId: tA })).task;
results.scanRows = ta.processed.map((p) => `${p.bvid}:${p.status}${p.reason ? '(' + p.reason + ')' : ''}`);
results.scanOk = {
  status: ta.status,
  channelCalls: chCalls,
  okTokens: (ta.processed.find((p) => p.status === 'ok') || {}).tokens,
  tagged: (ta.processed.find((p) => p.status === 'ok') || {}).taggedCount
};

// 场景 B：不限分区（推荐流）+ 分析评论：黑名单 / 数量限制
recQueue.push(['BV2', 'BV6', 'BV5', 'BV7']);
let tB;
{
  const r = await call({ type: 'AI_TASK_CREATE', spaceId: 's1', partition: '', maxVideos: 2, maxComments: 10, analyzeComments: true });
  tB = r.task.task_id;
}
await call({ type: 'AI_TASK_START', taskId: tB });
for (let i = 0; i < 8; i++) {
  const s = await call({ type: 'AI_TASK_STEP', taskId: tB });
  if (s.task && s.task.status === 'done') break;
}
const tb = (await call({ type: 'AI_TASK_GET', taskId: tB })).task;
results.recRows = tb.processed.map((p) => `${p.bvid}:${p.status}${p.reason ? '(' + p.reason + ')' : ''}`);
results.recDone = {
  status: tb.status,
  stopReason: tb.stopReason,
  okCount: tb.processed.filter((p) => p.status === 'ok').length,
  usage: tb.usage
};

// 删除
const delA = await call({ type: 'AI_TASK_DELETE', taskId: tA });
const delB = await call({ type: 'AI_TASK_DELETE', taskId: tB });
results.delete = { ok: !delA.error && !delB.error, left: (storage.ai_tasks || []).length };

console.log(JSON.stringify(results, null, 2));

const checks = {
  channelZh: !!results.channelZh && results.channelZh.tid === 1010 && results.channelZh.route === 'knowledge',
  channelUrl: !!results.channelUrl && results.channelUrl.tid === 1012 && results.channelUrl.route === 'tech',
  channelBad: results.channelBad === null,
  scanUsesChannel: results.scanOk.channelCalls >= 1,
  scanNoSubtitleSkipped: results.scanRows.includes('BV8:skipped(无 AI 字幕（扫描模式跳过）)'),
  scanOkHasTokens: results.scanOk.okTokens > 0,
  recBlacklistVideo: results.recRows.includes('BV6:skipped(视频在空间黑名单)'),
  recBlacklistCreator: results.recRows.includes('BV5:skipped(UP 主在空间黑名单)'),
  recDone: results.recDone.status === 'done' && /达到视频个数限制/.test(results.recDone.stopReason) && results.recDone.okCount === 2,
  deleteOk: results.delete.ok && results.delete.left === 0
};
console.log('逐项判定：', JSON.stringify(checks, null, 2));
const pass = Object.values(checks).every(Boolean);
console.log('测试结果：', pass ? 'PASS' : 'FAIL');
process.exit(pass ? 0 : 1);

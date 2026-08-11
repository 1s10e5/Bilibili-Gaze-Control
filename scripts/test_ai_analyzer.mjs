#!/usr/bin/env node
/**
 * test_ai_analyzer.mjs — AI Analyzer v0.1 端到端功能测试
 *
 * 真实数据：BV1PwBuBtEZo（多P），定位第 1 个分P；
 * 评论按时间新→旧，只评价最新 N 条（默认 100，不足则全量）；
 * 使用 key.txt 里的 DeepSeek Key + deepseek-v4-flash（测试模型）。
 *
 * 用法：node scripts/test_ai_analyzer.mjs [bvid] [partIndex] [maxComments]
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const AICore = require('../extension/ai/ai-core.js');
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const BVID = process.argv[2] || 'BV1PwBuBtEZo';
const PART_INDEX = Number(process.argv[3]) || 1;
const MAX_COMMENTS = Number(process.argv[4]) || 100;
const MODEL = process.env.AI_MODEL || 'deepseek-v4-flash';

function readKey() {
  const text = readFileSync(path.join(root, 'key.txt'), 'utf8');
  const line = text.split(/\r?\n/).find((l) => l.trim().toLowerCase().startsWith('deepseek'));
  if (!line) throw new Error('key.txt 中没有 deepseek 配置');
  return line.split(/[:：]/).slice(1).join(':').trim();
}

// 预填 cookies.txt（用户更新的登录 Cookie；键值对以 ; 分隔）
function readCookies() {
  try {
    const text = readFileSync(path.join(root, 'cookies.txt'), 'utf8').trim();
    const jar = new Map();
    for (const pair of text.split(';')) {
      const i = pair.indexOf('=');
      if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
    return jar;
  } catch (e) {
    return new Map();
  }
}

/* ---------- 1) background 消息路由冒烟（VM + stub chrome） ---------- */
function backgroundSmokeTest() {
  const storage = {};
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
      onMessage: { addListener: () => {} },
      openOptionsPage: () => {},
      getURL: (p) => p
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    tabs: { create: async () => {} }
  };
  globalThis.indexedDB = { open: () => ({ onupgradeneeded: null, onsuccess: null, onerror: null }) };
  globalThis.importScripts = (p) => {
    if (String(p).endsWith('ai-core.js')) {
      vm.runInThisContext(readFileSync(path.join(root, 'extension/ai/ai-core.js'), 'utf8'));
    }
  };
  vm.runInThisContext(readFileSync(path.join(root, 'extension/background.js'), 'utf8'));
  return { storage };
}

/* ---------- 2) 真实 AI 分析 ---------- */
const apiKey = readKey();
const jar = readCookies();
console.log(`已加载 cookies.txt：${jar.size} 个 Cookie 字段（DedeUserID=${jar.get('DedeUserID') || '无'}）`);
const bili = AICore.createBiliClient({ cookieJar: jar });
const progressLines = [];

console.log('==============================================');
console.log(`AI Analyzer v0.1 测试 · ${BVID} · 第 ${PART_INDEX} P · 最新 ${MAX_COMMENTS} 条评论`);
console.log(`模型：${MODEL}`);
console.log('==============================================');

const TEST_SPACE = {
  id: 'default',
  name: '默认空间',
  includedKeywords: [],
  excludedKeywords: [],
  aiCriteria: '只标记与课程/工具使用相关的评论；广告与营销内容标为“虚假的”；纯灌水与无信息评论不标。',
  aiStrictness: 4
};

const t0 = Date.now();
const result = await AICore.runAnalysis({
  bvid: BVID,
  partIndex: PART_INDEX,
  maxComments: MAX_COMMENTS,
  apiKey,
  model: MODEL,
  bili,
  space: TEST_SPACE,
  onProgress: (line) => { progressLines.push(line); console.log('  · ' + line); }
});
const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);

// 落盘完整结果
const outDir = path.join(root, 'scripts', 'output');
mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `ai_analysis_${BVID}_p${result.part.page}.json`);
writeFileSync(outFile, JSON.stringify({
  generatedAt: new Date().toISOString(),
  model: MODEL,
  promptVersion: result.promptVersion,
  bvid: BVID,
  partIndex: result.part.page,
  part: result.part,
  video: result.video,
  tags: result.tags,
  space: result.space,
  allCommentCount: result.allCommentCount,
  analyzedComments: result.comments.map((c) => ({
    rpid: c.rpid, mid: c.mid, uname: c.uname, ctime: c.ctime, like: c.like, content: c.content
  })),
  analysis: result.analysis,
  usage: result.usage,
  errors: result.errors,
  progress: progressLines
}, null, 2), 'utf8');

/* ---------- 3) 汇总输出 ---------- */
const va = result.analysis.video_analysis || {};
const tagCount = new Map();
for (const item of result.analysis.comment_analysis || []) {
  for (const t of item.tags || []) tagCount.set(t.name, (tagCount.get(t.name) || 0) + 1);
}
const topTags = [...tagCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
const avgConf = (() => {
  const all = (result.analysis.comment_analysis || []).flatMap((i) => (i.tags || []).map((t) => t.confidence));
  return all.length ? (all.reduce((s, c) => s + c, 0) / all.length).toFixed(2) : '0';
})();

console.log('\n---------- 结果汇总 ----------');
console.log(`视频：${result.video.title}`);
console.log(`第 ${result.part.page} P：${result.part.part}（${result.part.duration}s） · UP：${result.video.owner.name}`);
console.log(`标签：${(result.tags || []).join('、') || '无'}`);
console.log(`AI 字幕：${result.subtitle && result.subtitle.ok ? '已获取（' + (result.subtitle.lines || []).length + ' 句，' + result.subtitle.lan + '）' : '无（' + ((result.subtitle && result.subtitle.error) || '') + '）'}`);
console.log(`评价标准：严格度 ${result.space.aiStrictness}/5 · 自定义：${(result.space.aiCriteria || '无').slice(0, 60)}`);
console.log(`可达评论 ${result.allCommentCount} 条 → 预过滤后分析 ${result.comments.length} 条（按时间新→旧）`);
console.log(`视频分析：${va.summary || '（无）'}`);
console.log(`  分类=${va.category || '-'} 相关度=${Number(va.relevance_score || 0).toFixed(2)} 匹配空间=${va.is_relevant_to_space ? '是' : '否'}`);
console.log(`被标记评论：${result.analysis.comment_analysis.length} 条 · 平均置信度 ${avgConf}`);
console.log(`Top 标签：${topTags.map(([n, c]) => `${n}×${c}`).join('  ') || '无'}`);
console.log(`Token：${JSON.stringify(result.usage)}`);
console.log(`耗时：${elapsedSec}s · 批次：${result.chunkCount}`);
if (result.errors && result.errors.length) console.log(`校验提示：${result.errors.join('；')}`);
console.log(`完整结果已保存：${outFile}`);

/* ---------- 4) background 冒烟 ---------- */
console.log('\n---------- background 路由冒烟 ----------');
backgroundSmokeTest();
const src = readFileSync(path.join(root, 'extension/background.js'), 'utf8');
const hasAiRoutes = ['AI_GET_SETTINGS', 'AI_SAVE_SETTINGS', 'AI_ANALYZE_VIDEO', 'AI_GET_ANALYSES', 'AI_DELETE_ANALYSIS']
  .every((t) => src.includes(`case '${t}'`));
const hasStore = src.includes("createObjectStore('ai_analyses'");
const hasImport = src.includes("importScripts('ai/ai-core.js')");
console.log('AI 消息路由已注册：', hasAiRoutes);
console.log('ai_analyses 存储已定义：', hasStore);
console.log('ai-core 已挂载：', hasImport && typeof globalThis.AICore === 'object');

const pass = result.ok && result.analysis.comment_analysis.length >= 0
  && hasAiRoutes && hasStore && hasImport && typeof globalThis.AICore === 'object';
console.log('\n测试结果：', pass ? 'PASS' : 'FAIL');
process.exit(pass ? 0 : 1);

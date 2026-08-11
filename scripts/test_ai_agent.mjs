#!/usr/bin/env node
/**
 * test_ai_agent.mjs — AI 刷视频任务（Auto Browse v0.3）真实数据链路测试
 *
 * 用真实网络（cookies.txt + key.txt）：拉推荐流或指定分区视频 → 候选去重 → 视频信息 →
 * 空间过滤 → 对第一个合格视频做真实 DeepSeek 分析（评论数可调，默认 20 条省钱）。
 * 扫描模式（--scan）跳过无 AI 字幕的视频，只做视频内容判断（验证 scan 也能产出 token）。
 *
 * 用法：node scripts/test_ai_agent.mjs [maxComments] [pageSize] [partition] [--scan]
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const AICore = require('../extension/ai/ai-core.js');
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MAX_COMMENTS = Number(process.argv[2]) || 20;
const PAGE_SIZE = Number(process.argv[3]) || 20;
const PARTITION = process.argv[4] || '';
const SCAN = process.argv.includes('--scan');

function readKey() {
  const text = readFileSync(path.join(root, 'key.txt'), 'utf8');
  const line = text.split(/\r?\n/).find((l) => l.trim().toLowerCase().startsWith('deepseek'));
  if (!line) throw new Error('key.txt 中没有 deepseek 配置');
  return line.split(/[:：]/).slice(1).join(':').trim();
}

function readCookies() {
  try {
    const jar = new Map();
    for (const pair of readFileSync(path.join(root, 'cookies.txt'), 'utf8').trim().split(';')) {
      const i = pair.indexOf('=');
      if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
    return jar;
  } catch (e) { return new Map(); }
}

const apiKey = readKey();
const jar = readCookies();
const bili = AICore.createBiliClient({ cookieJar: jar });

console.log('==============================================');
console.log('AI 刷视频任务 · 真实数据链路测试');
console.log(`模型：${AICore.DEFAULT_MODEL} · 每视频评论上限：${MAX_COMMENTS} · 分区：${PARTITION || '不限（推荐流）'} · 模式：${SCAN ? '扫描（只分析视频）' : '视频+评论'}`);
console.log('==============================================');

// 1) 视频来源：指定分区 → 分区频道页；否则首页推荐流
let sourceName;
let rec;
if (PARTITION) {
  const ch = AICore.resolveChannel(PARTITION);
  if (!ch) { console.log('无法解析分区：' + PARTITION); process.exit(1); }
  sourceName = `分区「${ch.name}」（/c/${ch.route}/）`;
  console.log(`\n[1] 从${sourceName}拉取视频…`);
  rec = await bili.getChannelVideos({ tid: ch.tid, route: ch.route, requestCnt: PAGE_SIZE, page: 1 });
} else {
  sourceName = '首页推荐流';
  console.log('\n[1] 拉取首页推荐流（ps=' + PAGE_SIZE + '）…');
  rec = await bili.getRecommendations({ ps: PAGE_SIZE, freshIdx: 1 });
}
console.log('候选（含 bvid）：', rec.length, '条');

// 2) 候选去重 + 视频信息
console.log('\n[2] 逐个补全视频信息（UP / 时长）…');
const seen = new Set();
const candidates = [];
for (const it of rec) {
  if (seen.has(it.bvid)) continue;
  seen.add(it.bvid);
  if (candidates.length >= 8) break;
  try {
    const v = await bili.getVideoInfo(it.bvid);
    candidates.push({
      bvid: it.bvid,
      title: v.title,
      tname: v.tname || '',
      ownerMid: v.owner.mid,
      duration: v.pages[0] ? v.pages[0].duration : 0,
      cid: v.pages[0] ? v.pages[0].cid : ''
    });
  } catch (e) { /* 跳过信息获取失败的候选 */ }
}
for (const c of candidates) {
  console.log(`- ${c.bvid} | ${c.tname || '未知分区'} | ${c.title.slice(0, 24)} | UP ${c.ownerMid} | ${Math.round(c.duration / 60)}min`);
}

// 3) 空间过滤（默认空间 + 自定义标准；模拟任务约束）
const space = {
  id: 'default',
  name: '默认空间',
  includedKeywords: [],
  excludedKeywords: [],
  videoBlacklist: [],
  creatorBlacklist: [],
  aiCriteria: '只标记与视频内容相关的评论；广告标“虚假的”。',
  aiStrictness: 4
};
const eligible = candidates;
console.log('\n[3] 空间过滤后合格：', eligible.length, '条');

// 4) 扫描模式：跳过无 AI 字幕的视频
let target = null;
let subtitleInfo = null;
if (SCAN) {
  console.log('\n[4] 扫描模式：检查候选 AI 字幕（无字幕跳过）…');
  for (const c of eligible) {
    const sub = await bili.getAiSubtitle(c.bvid, c.cid);
    if (sub && sub.ok) {
      target = c;
      subtitleInfo = sub;
      console.log(`  · ${c.bvid} 有 AI 字幕（${sub.lines.length} 句）→ 分析`);
      break;
    }
    console.log(`  · ${c.bvid} 无 AI 字幕 → 跳过`);
  }
  if (!target) {
    console.log(`候选 ${eligible.length} 条均无 AI 字幕，测试结束（符合预期：扫描模式跳过）。`);
    process.exit(0);
  }
} else {
  target = eligible[0];
}
if (!target) {
  console.log('没有合格候选，测试结束。');
  process.exit(0);
}

console.log(`\n[5] 分析合格视频 ${target.bvid}（评论上限 ${MAX_COMMENTS}）…`);
const t0 = Date.now();
const result = await AICore.runAnalysis({
  bvid: target.bvid,
  partIndex: 1,
  maxComments: MAX_COMMENTS,
  analyzeComments: !SCAN,
  apiKey,
  model: AICore.DEFAULT_MODEL,
  maxTokens: 20000,
  bili,
  space,
  subtitle: subtitleInfo,
  onProgress: (line) => console.log('  · ' + line)
});
const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

const va = result.analysis.video_analysis || {};
const tagged = result.analysis.comment_analysis || [];
console.log('\n---------- 任务条目（模拟） ----------');
const entry = {
  bvid: target.bvid,
  title: result.video.title,
  partition: target.tname,
  status: 'ok',
  reason: '',
  commentCount: result.comments.length,
  taggedCount: tagged.length,
  tokens: (result.usage && result.usage.total_tokens) || 0,
  elapsedSec: elapsed,
  scan: SCAN,
  videoAnalysis: {
    summary: va.summary,
    category: va.category,
    relevance: va.relevance_score,
    matchesSpace: va.is_relevant_to_space
  }
};
console.log(JSON.stringify(entry, null, 2));
console.log(`字幕：${result.subtitle && result.subtitle.ok ? '有（' + result.subtitle.lines.length + ' 句）' : '无'}`);

const outDir = path.join(root, 'scripts', 'output');
mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `ai_agent_${target.bvid}.json`);
writeFileSync(outFile, JSON.stringify({
  generatedAt: new Date().toISOString(),
  model: AICore.DEFAULT_MODEL,
  source: sourceName,
  scan: SCAN,
  space,
  candidates,
  entry,
  analysis: result.analysis,
  usage: result.usage
}, null, 2), 'utf8');
console.log(`完整结果：${outFile}`);

const pass = result.ok && target.bvid && entry.status === 'ok' && entry.tokens > 0;
console.log('\n测试结果：', pass ? 'PASS' : 'FAIL');
process.exit(pass ? 0 : 1);

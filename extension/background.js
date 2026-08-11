/**
 * background.js — Service Worker
 * 职责：持有 IndexedDB 数据层（扩展源内），处理来自 content script / popup 的消息。
 * 完全本地运行，不连接任何云端服务器。
 */
'use strict';

// AI Analyzer v0.1 核心（纯逻辑 + 网络调用；无 chrome API 依赖）
importScripts('ai/ai-core.js');

const DB_NAME = 'bcr_db';
const DB_VERSION = 2; // v2：新增 ai_analyses 存储（AI 分析记录）

// 默认标签（V0.3X 起按三个层次组织：内容质量 / 行为质量 / 信息价值，另加通用偏好。
// level 用于标签菜单分组与信誉语义；category 仅用于 UI 配色；weight 用于信誉/排序计算。）
const DEFAULT_TAGS = [
  // 内容质量
  { tag_id: 'correct',       name: '正确的',     category: 'positive', weight: 2,  level: 'content' },
  { tag_id: 'wrong',         name: '错误的',     category: 'negative', weight: -2, level: 'content' },
  { tag_id: 'skilled',       name: '水平高的',   category: 'positive', weight: 3,  level: 'content' },
  { tag_id: 'lowskill',      name: '水平低的',   category: 'negative', weight: -3, level: 'content' },
  { tag_id: 'fake',          name: '虚假的',     category: 'negative', weight: -3, level: 'content' },
  { tag_id: 'informative',   name: '信息丰富的', category: 'positive', weight: 2,  level: 'content' },
  { tag_id: 'thin',          name: '信息不足的', category: 'negative', weight: -1, level: 'content' },
  { tag_id: 'clear',         name: '解释清晰的', category: 'positive', weight: 2,  level: 'content' },
  { tag_id: 'confusing',     name: '解释混乱的', category: 'negative', weight: -2, level: 'content' },
  // 行为质量
  { tag_id: 'flamewar',      name: '引战的',     category: 'negative', weight: -2, level: 'behavior' },
  { tag_id: 'counterfeit',   name: '反串的',     category: 'negative', weight: -2, level: 'behavior' },
  { tag_id: 'attack',        name: '攻击的',     category: 'negative', weight: -2, level: 'behavior' },
  { tag_id: 'spam',          name: '刷屏的',     category: 'negative', weight: -1, level: 'behavior' },
  { tag_id: 'meaningless',   name: '无意义的',   category: 'negative', weight: -2, level: 'behavior' },
  // 信息价值
  { tag_id: 'funny',         name: '有趣的',     category: 'positive', weight: 1,  level: 'value' },
  { tag_id: 'joyful',        name: '欢乐的',     category: 'positive', weight: 1,  level: 'value' },
  { tag_id: 'hilarious',     name: '搞笑的',     category: 'positive', weight: 1,  level: 'value' },
  { tag_id: 'inspiring',     name: '有启发的',   category: 'positive', weight: 3,  level: 'value' },
  { tag_id: 'supplementary', name: '补充知识',   category: 'positive', weight: 2,  level: 'value' },
  { tag_id: 'question',      name: '提出问题',   category: 'positive', weight: 1,  level: 'value' },
  { tag_id: 'resource',      name: '提供资料',   category: 'positive', weight: 2,  level: 'value' },
  { tag_id: 'prestigious',   name: '有威望的',   category: 'positive', weight: 3,  level: 'value' },
  // 通用偏好（中性）
  { tag_id: 'liked',         name: '喜欢的',     category: 'neutral',  weight: 0,  level: 'general' },
  { tag_id: 'confused',      name: '疑惑',       category: 'neutral',  weight: 0,  level: 'general' },
  { tag_id: 'controversial', name: '争议',       category: 'neutral',  weight: 0,  level: 'general' },
  { tag_id: 'weird',         name: '奇怪的',     category: 'neutral',  weight: 0,  level: 'general' }
];

let dbPromise = null;

/* ---------- 空间（V0.3X） ----------
 * 空间是规则容器：B 站分区/标签匹配、空间内视频黑名单、UP 主黑名单、评论排序权重。
 * 评论记录与信誉全部按空间隔离。数据存 chrome.storage.local（key: bcr_spaces）。
 * 内置"默认空间"（id='default'）不可删除，是视频未命中任何用户空间时的兜底。
 */
const SPACES_KEY = 'bcr_spaces';

const DEFAULT_SPACE = {
  id: 'default',
  name: '默认空间',
  icon: '◎',
  builtin: true,
  includedKeywords: [], // 命中任一关键词（分区名/视频标签）即匹配
  excludedKeywords: [], // 命中任一关键词则不匹配（优先级高于 included）
  videoBlacklist: [],   // [{bvid, name, createdAt}]
  creatorBlacklist: [], // [{mid, name, reason, createdAt}]
  sortWeights: { commentQuality: 40, commenterReputation: 35, communityFeedback: 15, time: 10 },
  // AI 分析（V0.1.1）：空间级评价标准，随空间规则一起告诉 AI
  aiCriteria: '',       // 用户自定义评价标准（如：只标记技术相关评论 / 忽略广告）
  aiStrictness: 3,      // 严格度：1=宽松 … 5=严格（3=适中）
  createdAt: 0,
  updatedAt: 0
};

function normalizeSpace(sp) {
  const base = Object.assign({}, DEFAULT_SPACE, sp || {}, {
    includedKeywords: Array.isArray((sp || {}).includedKeywords) ? sp.includedKeywords : [],
    excludedKeywords: Array.isArray((sp || {}).excludedKeywords) ? sp.excludedKeywords : [],
    videoBlacklist: Array.isArray((sp || {}).videoBlacklist) ? sp.videoBlacklist : [],
    creatorBlacklist: Array.isArray((sp || {}).creatorBlacklist) ? sp.creatorBlacklist : [],
    sortWeights: Object.assign({}, DEFAULT_SPACE.sortWeights, ((sp || {}).sortWeights) || {}),
    aiCriteria: String((sp || {}).aiCriteria || ''),
    aiStrictness: [1, 2, 3, 4, 5].includes(Number((sp || {}).aiStrictness))
      ? Number((sp || {}).aiStrictness)
      : 3
  });
  base.name = String(base.name || '').trim() || '未命名空间';
  base.icon = String(base.icon || '').trim() || (base.id === 'default' ? '◎' : '□');
  return base;
}

async function getSpaces() {
  const s = (await chrome.storage.local.get(SPACES_KEY))[SPACES_KEY];
  let list = Array.isArray(s) ? s.map(normalizeSpace) : [];
  if (!list.some((x) => x.id === 'default')) {
    list.unshift(normalizeSpace(DEFAULT_SPACE));
  }
  await chrome.storage.local.set({ [SPACES_KEY]: list });
  return list;
}

async function saveSpaces(list) {
  await chrome.storage.local.set({ [SPACES_KEY]: list });
  return list;
}

// 判断视频是否匹配某空间。返回 null=不匹配；否则 {matched, keyword}
function spaceMatchScore(space, tname, tags) {
  const pool = [tname, ...(tags || [])].filter(Boolean).map(String);
  const hay = pool.join('|');
  for (const kw of space.excludedKeywords || []) {
    if (kw && hay.includes(kw)) return null;
  }
  const inc = space.includedKeywords || [];
  if (!inc.length) return { matched: false, keyword: '' };
  for (const kw of inc) {
    if (kw && hay.includes(kw)) return { matched: true, keyword: kw };
  }
  return null;
}

// 视频 → 空间匹配：用户空间优先（首个命中），全部未命中则落到默认空间
function matchVideoSpace(spaces, tname, tags) {
  const list = (spaces || []).filter((s) => s.id !== 'default');
  for (const s of list) {
    const m = spaceMatchScore(s, tname, tags);
    if (m) return { space: s, matched: m.matched, keyword: m.keyword };
  }
  const def = (spaces || []).find((s) => s.id === 'default') || DEFAULT_SPACE;
  return { space: def, matched: false, keyword: '' };
}

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('users')) {
        db.createObjectStore('users', { keyPath: 'user_id' });
      }
      if (!db.objectStoreNames.contains('comments')) {
        const s = db.createObjectStore('comments', { keyPath: 'comment_id' });
        s.createIndex('user_id', 'user_id');
      }
      if (!db.objectStoreNames.contains('tags')) {
        db.createObjectStore('tags', { keyPath: 'tag_id' });
      }
      if (!db.objectStoreNames.contains('records')) {
        const s = db.createObjectStore('records', { keyPath: 'record_id' });
        s.createIndex('target_user_id', 'target_user_id');
        s.createIndex('comment_id', 'comment_id');
        s.createIndex('tag_id', 'tag_id');
      }
      if (!db.objectStoreNames.contains('ai_analyses')) {
        const s = db.createObjectStore('ai_analyses', { keyPath: 'analysis_id' });
        s.createIndex('target_id', 'target_id');
      }
      if (!db.objectStoreNames.contains('challenges')) {
        const s = db.createObjectStore('challenges', { keyPath: 'challenge_id' });
        s.createIndex('record_id', 'record_id');
        s.createIndex('creator_id', 'creator_id');
      }
      // 首次建库时写入默认标签
      const tagsStore = e.target.transaction.objectStore('tags');
      if (tagsStore) {
        for (const t of DEFAULT_TAGS) tagsStore.put(t);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function getDB() {
  if (!dbPromise) dbPromise = openDB();
  return dbPromise;
}

function reqP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(store, mode, fn) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    try {
      const r = fn(s, t);
      t.oncomplete = () => resolve(r);
    } catch (err) {
      reject(err);
    }
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('aborted'));
  });
}

function get(store, key) { return tx(store, 'readonly', (s) => reqP(s.get(key))); }
function getAll(store) { return tx(store, 'readonly', (s) => reqP(s.getAll())); }
function getAllByIndex(store, index, value) {
  return tx(store, 'readonly', (s) => reqP(s.index(index).getAll(value)));
}
function put(store, value) { return tx(store, 'readwrite', (s) => { s.put(value); }); }
function del(store, key) { return tx(store, 'readwrite', (s) => { s.delete(key); }); }

// 补种默认标签（用于旧数据库：已建库但 tags 表为空的情况；已有标签缺 level 时补齐）
async function seedDefaultTags() {
  for (const t of DEFAULT_TAGS) {
    const ex = await get('tags', t.tag_id);
    if (!ex) await put('tags', t);
    else if (!ex.level) await put('tags', Object.assign({}, ex, { level: t.level, weight: ex.weight || t.weight }));
  }
}

/* ---------- 空间信誉 / 评论质量（V0.3X） ---------- */

// 记录强度：1=轻微 2=普通 3=明显（默认普通）
const STRENGTH_MULT = { 1: 0.5, 2: 1, 3: 1.5 };

function strengthMult(r) {
  const m = STRENGTH_MULT[Number(r && r.strength)];
  return m || 1;
}

// 信誉衰减：近期评价权重大于历史评价，但旧数据不完全消失
function decayFactor(ts) {
  const age = Date.now() - Number(ts || 0);
  if (!(age > 0)) return 1;
  const year = 365 * 24 * 3600 * 1000;
  if (age < year) return 1;
  if (age < 2 * year) return 0.7;
  if (age < 3 * year) return 0.4;
  return 0.2;
}

// 记录是否属于某空间（旧记录无 space_id 视为默认空间）
function recordInSpace(r, spaceId) {
  const sid = String(r && r.space_id ? r.space_id : 'default');
  return sid === String(spaceId || 'default');
}

const tagRowCache = new Map(); // 内存缓存标签权重（导入标签后清空）
async function tagRowWeight(tagId) {
  if (tagRowCache.has(tagId)) return tagRowCache.get(tagId);
  const t = await get('tags', String(tagId || ''));
  const w = t ? (Number(t.weight) || 0) : 0;
  tagRowCache.set(tagId, w);
  return w;
}

// 评论者空间信誉：raw = Σ(标签权重 × 强度 × 时间衰减)，再 soft 归一化到 [-100, 100]
// 无评价数据 = 0（中性），高信誉为正、低信誉为负。
async function computeSpaceReputation(mid, spaceId) {
  const records = (await getAllByIndex('records', 'target_user_id', String(mid || '')))
    .filter((r) => recordInSpace(r, spaceId) && String(r.source) !== 'ai');
  let raw = 0;
  let count = 0;
  for (const r of records) {
    const w = await tagRowWeight(r.tag_id);
    raw += w * strengthMult(r) * decayFactor(r.create_time || r.imported_at || Date.now());
    count += 1;
  }
  const score = Math.round(100 * Math.tanh(raw / 10));
  return { score, count, raw: Math.round(raw * 10) / 10 };
}

// 评论自身质量：基于本空间内该评论的标签聚合（质疑数削减），再加"最低信息量"微调。
// records 应为该评论在本空间的全部标记；challengeCounts: tag_id -> 质疑数
async function computeCommentQuality(records, challengeCounts, contentLen) {
  // AI 建议不计入用户信誉/评论质量（V0.1：AI 只建议，不替代用户评价）
  records = records.filter((r) => String(r.source) !== 'ai');
  const byTag = new Map(); // tag_id -> {records: [], challenges: 0}
  for (const r of records) {
    const e = byTag.get(r.tag_id) || { records: [], challenges: 0 };
    e.records.push(r);
    byTag.set(r.tag_id, e);
  }
  const chEntries = challengeCounts instanceof Map
    ? [...challengeCounts.entries()]
    : Object.entries(challengeCounts || {});
  for (const [tid, chs] of chEntries) {
    if (byTag.has(tid)) byTag.get(tid).challenges = Number(chs) || 0;
  }
  let raw = 0;
  for (const [, e] of byTag) {
    const w = await tagRowWeight(e.records[0].tag_id);
    const count = e.records.length;
    const effective = Math.max(0, count - e.challenges);
    if (!effective) continue;
    const avgMult = e.records.reduce((s, r) => s + strengthMult(r), 0) / count;
    raw += w * effective * avgMult;
  }
  // 最低信息量微调（纯本地启发式，不涉及 AI）：过短评论压低、长内容轻微加分
  const len = Number(contentLen) || 0;
  let bonus = 0;
  if (len > 0 && len < 6) bonus = -8;
  else if (len > 0 && len < 15) bonus = -3;
  else if (len >= 80) bonus = 4;
  else if (len >= 200) bonus = 6;
  const score = Math.max(-100, Math.min(100, Math.round(100 * Math.tanh(raw / 8)) + bonus));
  return { score, raw: Math.round(raw * 10) / 10, recordCount: records.length };
}

/* ---------- 消息处理 ---------- */

async function handle(msg) {
  switch (msg.type) {
    case 'PING': return { ok: true };
    case 'SET_CURRENT_USER': {
      const uid = String(msg.uid || '');
      await chrome.storage.local.set({ current_user_id: uid });
      return { ok: true, uid };
    }
    case 'GET_CURRENT_USER': {
      const s = await chrome.storage.local.get('current_user_id');
      return { ok: true, uid: s.current_user_id || '' };
    }
    case 'GET_OR_CREATE_ANON_ID': {
      const s = await chrome.storage.local.get('anon_id');
      if (s.anon_id) return { ok: true, uid: s.anon_id };
      const id = 'anon_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
      await chrome.storage.local.set({ anon_id: id });
      return { ok: true, uid: id };
    }
    case 'GET_TAGS': {
      let tags = await getAll('tags');
      if (!tags.length) {
        // 旧数据库首次使用：自动补种默认标签
        await seedDefaultTags();
        tags = await getAll('tags');
      }
      return { ok: true, tags };
    }
    case 'QUERY_COMMENTS': return handleQueryComments(msg);
    case 'QUERY_USERS': return handleQueryUsers(msg);
    case 'ADD_RECORD': return handleAddRecord(msg);
    case 'TOGGLE_CHALLENGE': return handleToggleChallenge(msg);
    // 空间（V0.3X）
    case 'GET_SPACES': {
      const spaces = await getSpaces();
      return { ok: true, spaces, defaultId: 'default' };
    }
    case 'SAVE_SPACE': return handleSaveSpace(msg);
    case 'DELETE_SPACE': return handleDeleteSpace(msg);
    case 'MATCH_VIDEO_SPACE': {
      const spaces = await getSpaces();
      const m = matchVideoSpace(spaces, String(msg.tname || ''), Array.isArray(msg.tags) ? msg.tags : []);
      return { ok: true, space: normalizeSpace(m.space), matched: m.matched, keyword: m.keyword };
    }
    case 'DB_STATS': return handleDbStats();
    case 'EXPORT': return handleExport();
    case 'IMPORT': return handleImport(msg);
    // 学习过滤器模块
    case 'GET_FILTER_STATE': return handleGetFilterState();
    case 'UPDATE_FILTER_SETTINGS': return handleUpdateFilterSettings(msg);
    case 'ADD_REJECT_TAG': return handleAddRejectTag(msg);
    case 'REMOVE_REJECT_TAG': return handleRemoveRejectTag(msg);
    case 'ADD_BLOCKED_CREATOR': return handleAddBlockedCreator(msg);
    case 'REMOVE_BLOCKED_CREATOR': return handleRemoveBlockedCreator(msg);
    case 'SET_VIDEO_TAG': return handleSetVideoTag(msg);
    case 'RECORD_FILTER_EVENTS': return handleRecordFilterEvents(msg);
    case 'GET_FILTER_LOG': return handleGetFilterLog(msg);
    case 'CLEAR_FILTER_LOG': return handleClearFilterLog();
    case 'RESET_FILTER_STATS': return handleResetFilterStats();
    case 'EXPORT_FILTER_CONFIG': return handleExportFilterConfig();
    case 'IMPORT_FILTER_CONFIG': return handleImportFilterConfig(msg);
    case 'GET_LEARNING_VIDEOS': return handleGetLearningVideos(msg);
    case 'UPDATE_VIDEO_LOCAL': return handleUpdateVideoLocal(msg);
    case 'REMOVE_LEARNING_VIDEO': return handleRemoveLearningVideo(msg);
    case 'GET_VIDEO_NATIVE_TAGS': return handleGetVideoNativeTags(msg);
    case 'SAVE_VIDEO_NATIVE_TAGS': return handleSaveVideoNativeTags(msg);
    // AI 分析模块（AI Analyzer v0.1）
    case 'AI_GET_SETTINGS': {
      const s = await getAiSettings();
      return { ok: true, settings: s };
    }
    case 'AI_SAVE_SETTINGS': {
      const s = await saveAiSettings(msg.settings || {});
      return { ok: true, settings: s };
    }
    case 'AI_ANALYZE_VIDEO': return handleAiAnalyzeVideo(msg);
    case 'AI_GET_ANALYSES': return handleAiGetAnalyses(msg);
    case 'AI_DELETE_ANALYSIS': return handleAiDeleteAnalysis(msg);
    // AI 刷视频任务（Auto Browse v0.3）
    case 'AI_TASK_CREATE': return handleAiTaskCreate(msg);
    case 'AI_TASK_LIST': return handleAiTaskList();
    case 'AI_TASK_GET': return handleAiTaskGet(msg);
    case 'AI_TASK_START': return handleAiTaskStart(msg);
    case 'AI_TASK_STEP': return handleAiTaskStep(msg);
    case 'AI_TASK_STOP': return handleAiTaskStop(msg);
    case 'AI_TASK_RESUME': return handleAiTaskResume(msg);
    case 'AI_TASK_DELETE': return handleAiTaskDelete(msg);
    case 'OPEN_OPTIONS_PAGE': {
      chrome.runtime.openOptionsPage();
      return { ok: true };
    }
    case 'OPEN_LEARNING_PAGE': {
      chrome.tabs.create({ url: chrome.runtime.getURL('learning/learning.html') });
      return { ok: true };
    }
    default: return { error: '未知消息类型: ' + msg.type };
  }
}

/* ---------- 空间 CRUD（V0.3X） ---------- */

async function handleSaveSpace(msg) {
  const sp = msg.space || {};
  const spaces = await getSpaces();
  const id = String(sp.id || '');
  let target = spaces.find((x) => x.id === id);
  const now = Date.now();
  if (!target) {
    target = normalizeSpace(Object.assign({}, DEFAULT_SPACE, sp, {
      id: id || 'space_' + Math.random().toString(36).slice(2, 8),
      builtin: false,
      createdAt: now
    }));
    spaces.push(target);
  } else {
    const clean = Object.assign({}, sp, {
      id: target.id,
      builtin: target.builtin,
      createdAt: target.createdAt || now,
      updatedAt: now
    });
    Object.assign(target, normalizeSpace(clean));
  }
  target.updatedAt = now;
  await saveSpaces(spaces);
  return { ok: true, spaces: spaces.map(normalizeSpace) };
}

async function handleDeleteSpace(msg) {
  const id = String(msg.id || '');
  if (!id || id === 'default') return { error: '默认空间不可删除' };
  const spaces = await getSpaces();
  const next = spaces.filter((x) => x.id !== id);
  if (next.length === spaces.length) return { error: '空间不存在' };
  await saveSpaces(next);
  // 该空间的历史标记归入默认空间，保证数据仍可查看
  const all = await tx('records', 'readonly', (s) => reqP(s.getAll()));
  for (const r of all) {
    if (String(r.space_id) === id) {
      await put('records', Object.assign({}, r, { space_id: 'default' }));
    }
  }
  return { ok: true, spaces: next.map(normalizeSpace) };
}

/* ---------- 评论查询（空间隔离） ---------- */

async function handleQueryComments(msg) {
  const ids = [...new Set((msg.ids || []).map(String))];
  const uid = String(msg.uid || '');
  const spaceId = String(msg.spaceId || 'default');
  const comments = {};
  for (const id of ids) {
    const allRecords = await getAllByIndex('records', 'comment_id', id);
    const records = allRecords.filter((r) => recordInSpace(r, spaceId));
    const tagMap = new Map(); // tag_id -> {tag_id, count}
    for (const r of records) {
      const t = tagMap.get(r.tag_id) || { tag_id: r.tag_id, count: 0 };
      t.count += 1;
      tagMap.set(r.tag_id, t);
    }
    const challengeMap = new Map(); // tag_id -> 质疑次数
    const myChallenged = new Set();
    // 质疑按"该评论该标签的全部记录"计数（与空间无关，质疑对象是标签本身）
    for (const r of allRecords) {
      const chs = await getAllByIndex('challenges', 'record_id', r.record_id);
      for (const c of chs) {
        if (tagMap.has(r.tag_id)) {
          challengeMap.set(r.tag_id, (challengeMap.get(r.tag_id) || 0) + 1);
        }
        if (String(c.creator_id) === uid) myChallenged.add(r.tag_id);
      }
    }
    const tags = [];
    for (const [tid, t] of tagMap) {
      const tagRow = await get('tags', tid);
      tags.push({
        tag_id: tid,
        name: tagRow ? tagRow.name : tid,
        category: tagRow ? tagRow.category : 'neutral',
        weight: tagRow ? (tagRow.weight || 0) : 0,
        count: t.count,
        challenge: challengeMap.get(tid) || 0
      });
    }
    tags.sort((a, b) => (b.count - a.count) || 0);
    const myApplied = records.filter((r) => String(r.creator_id) === uid).map((r) => r.tag_id);
    // 评论自身质量（含最低信息量微调）
    const comment = await get('comments', id);
    const q = await computeCommentQuality(records, challengeMap, ((comment && comment.content) || '').length);
    comments[id] = {
      rpid: id,
      tags,
      myApplied,
      myChallenged: [...myChallenged],
      quality: q.score,
      qualityRaw: q.raw,
      spaceId
    };
  }
  return { ok: true, comments };
}

async function handleQueryUsers(msg) {
  const ids = [...new Set((msg.ids || []).map(String))];
  const spaceId = String(msg.spaceId || 'default');
  const users = {};
  for (const mid of ids) {
    if (!mid) continue;
    const user = await get('users', mid);
    const allRecords = await getAllByIndex('records', 'target_user_id', mid);
    const records = allRecords.filter((r) => recordInSpace(r, spaceId));
    const countMap = new Map();
    for (const r of records) countMap.set(r.tag_id, (countMap.get(r.tag_id) || 0) + 1);
    const tags = [];
    for (const [tid, count] of countMap) {
      const tagRow = await get('tags', tid);
      tags.push({
        tag_id: tid,
        name: tagRow ? tagRow.name : tid,
        category: tagRow ? tagRow.category : 'neutral',
        count
      });
    }
    tags.sort((a, b) => b.count - a.count);
    // 全局标签统计（可视化等仍可用；评论区的历史统计按空间隔离）
    const globalCountMap = new Map();
    for (const r of allRecords) globalCountMap.set(r.tag_id, (globalCountMap.get(r.tag_id) || 0) + 1);
    const tagsGlobal = [];
    for (const [tid, count] of globalCountMap) {
      const tagRow = await get('tags', tid);
      tagsGlobal.push({
        tag_id: tid,
        name: tagRow ? tagRow.name : tid,
        category: tagRow ? tagRow.category : 'neutral',
        count
      });
    }
    tagsGlobal.sort((a, b) => b.count - a.count);
    const reputation = await computeSpaceReputation(mid, spaceId);
    users[mid] = {
      mid,
      nickname: user ? user.nickname : '',
      avatar: user ? user.avatar : '',
      tags,
      tagsGlobal,
      reputation,
      spaceId
    };
  }
  return { ok: true, users };
}

async function handleAddRecord(msg) {
  const uid = String(msg.uid || '');
  const rpid = String(msg.rpid || '');
  const tagId = String(msg.tagId || '');
  const spaceId = String(msg.spaceId || 'default');
  const strength = [1, 2, 3].includes(Number(msg.strength)) ? Number(msg.strength) : 2;
  const source = String(msg.source || 'human') === 'ai' ? 'ai' : 'human';
  const confidence = Number(msg.confidence) || 0;
  const cm = msg.comment || {};
  const mid = String(cm.mid || '');
  if (!uid || !rpid || !tagId || !mid) return { error: '缺少必要参数' };
  const now = Date.now();
  // 被标记用户（B 站 UID 是唯一身份，不能使用用户名）
  const existingUser = await get('users', mid);
  if (existingUser) {
    await put('users', Object.assign({}, existingUser, { last_seen: now }));
  } else {
    await put('users', {
      user_id: mid,
      nickname: String(cm.uname || ''),
      avatar: String(cm.avatar || ''),
      first_seen: now,
      last_seen: now
    });
  }
  // 评论
  const existingComment = await get('comments', rpid);
  if (!existingComment) {
    await put('comments', {
      comment_id: rpid,
      video_id: String(msg.videoId || ''),
      user_id: mid,
      content: String(cm.content || ''),
      time: now
    });
  }
  // 标签记录：保留"谁标记了谁"；同一(空间,标记者,评论,标签)再次点击 = 撤销
  const recordId = `${spaceId}_${uid}_${rpid}_${tagId}`;
  const rec = await get('records', recordId);
  if (rec) {
    await del('records', recordId);
    return { ok: true, removed: true };
  }
  // 迁移：V0.3X 之前创建的记录 id 无空间前缀，首次在新空间标记时清理旧记录，避免重复计数
  const legacyId = `${uid}_${rpid}_${tagId}`;
  if (legacyId !== recordId) {
    const legacy = await get('records', legacyId);
    if (legacy) await del('records', legacyId);
  }
  const record = {
    record_id: recordId,
    creator_id: uid,
    target_user_id: mid,
    comment_id: rpid,
    tag_id: tagId,
    space_id: spaceId,
    strength,
    create_time: now,
    source,
    // 记录格式：标记导出者（本地创建的记录，导出者即创建者本人）
    exported_by: uid
  };
  if (confidence > 0) record.confidence = confidence;
  await put('records', record);
  return { ok: true, removed: false };
}

async function handleToggleChallenge(msg) {
  const uid = String(msg.uid || '');
  const rpid = String(msg.rpid || '');
  const tagId = String(msg.tagId || '');
  if (!uid || !rpid || !tagId) return { error: '缺少必要参数' };
  const records = (await getAllByIndex('records', 'comment_id', rpid)).filter((r) => r.tag_id === tagId);
  if (!records.length) return { error: '该评论没有此标签记录' };
  const recordIds = records.map((r) => r.record_id);
  const mine = [];
  for (const rid of recordIds) {
    const chs = await getAllByIndex('challenges', 'record_id', rid);
    chs.filter((c) => String(c.creator_id) === uid).forEach((c) => mine.push(c.challenge_id));
  }
  if (mine.length) {
    for (const cid of mine) await del('challenges', cid);
    return { ok: true, removed: true };
  }
  const now = Date.now();
  for (const rid of recordIds) {
    await put('challenges', { challenge_id: `${uid}_${rid}`, record_id: rid, creator_id: uid, time: now });
  }
  return { ok: true, removed: false };
}

async function handleDbStats() {
  const [users, comments, tags, records, challenges, aiAnalyses] = await Promise.all([
    getAll('users'), getAll('comments'), getAll('tags'), getAll('records'), getAll('challenges'), getAll('ai_analyses')
  ]);
  return {
    ok: true,
    stats: {
      users: users.length,
      comments: comments.length,
      tags: tags.length,
      records: records.length,
      challenges: challenges.length,
      aiAnalyses: aiAnalyses.length
    }
  };
}

async function handleExport() {
  const [users, comments, tags, records, challenges, aiAnalyses] = await Promise.all([
    getAll('users'), getAll('comments'), getAll('tags'), getAll('records'), getAll('challenges'), getAll('ai_analyses')
  ]);
  const spaces = await getSpaces();
  // 记录标记导出者是谁（反向追溯来源）
  const s = await chrome.storage.local.get('current_user_id');
  const exporterUid = s.current_user_id || '';
  const exporterUser = exporterUid ? await get('users', exporterUid) : null;
  return {
    ok: true,
    data: {
      app: 'bilibili-comment-reputation',
      version: 4, // v4：新增 aiAnalyses（AI 分析记录）
      exportedBy: {
        uid: exporterUid,
        nickname: exporterUser ? exporterUser.nickname : '',
        exportedAt: new Date().toISOString()
      },
      spaces, users, comments, tags, records, challenges, aiAnalyses
    }
  };
}

async function handleImport(msg) {
  const data = msg.data || {};
  const arr = (k) => (Array.isArray(data[k]) ? data[k] : []);
  const count = {
    users: { added: 0, skipped: 0 }, comments: { added: 0, skipped: 0 }, tags: { added: 0, skipped: 0 },
    records: { added: 0, skipped: 0 }, challenges: { added: 0, skipped: 0 }, spaces: { added: 0, skipped: 0 },
    aiAnalyses: { added: 0, skipped: 0 }
  };
  // 空间：按 id 跳过已存在，新空间加入（不覆盖已有配置）
  const spaces = await getSpaces();
  for (const sp of arr('spaces')) {
    if (!sp || !sp.id) continue;
    if (spaces.some((x) => x.id === sp.id)) { count.spaces.skipped++; continue; }
    spaces.push(normalizeSpace(Object.assign({}, sp, { id: sp.id, updatedAt: Date.now() })));
    count.spaces.added++;
  }
  await saveSpaces(spaces);
  for (const u of arr('users')) {
    if (!u || !u.user_id) continue;
    if (await get('users', u.user_id)) { count.users.skipped++; } else { await put('users', u); count.users.added++; }
  }
  for (const c of arr('comments')) {
    if (!c || !c.comment_id) continue;
    if (await get('comments', c.comment_id)) { count.comments.skipped++; } else { await put('comments', c); count.comments.added++; }
  }
  for (const t of arr('tags')) {
    if (!t || !t.tag_id) continue;
    if (await get('tags', t.tag_id)) { count.tags.skipped++; } else { await put('tags', t); count.tags.added++; }
  }
  tagRowCache.clear(); // 标签权重可能变化，清空内存缓存
  // 导入来源：文件导出者（用于反向追溯）。记录保留原有导出者，缺失时才补上。
  const exporterUid = data.exportedBy && data.exportedBy.uid ? String(data.exportedBy.uid) : '';
  const now = Date.now();
  for (const r of arr('records')) {
    if (!r || !r.record_id) continue;
    if (await get('records', r.record_id)) { count.records.skipped++; continue; }
    await put('records', Object.assign({}, r, {
      exported_by: r.exported_by || exporterUid || r.creator_id || '',
      imported_at: now
    }));
    count.records.added++;
  }
  for (const c of arr('challenges')) {
    if (!c || !c.challenge_id) continue;
    if (await get('challenges', c.challenge_id)) { count.challenges.skipped++; } else { await put('challenges', c); count.challenges.added++; }
  }
  for (const a of arr('aiAnalyses')) {
    if (!a || !a.analysis_id) continue;
    if (await get('ai_analyses', a.analysis_id)) { count.aiAnalyses.skipped++; } else { await put('ai_analyses', a); count.aiAnalyses.added++; }
  }
  return { ok: true, count };
}

/* ================= 学习过滤器模块（V0.1：推荐流过滤） =================
 * 数据存在 chrome.storage.local（与评论模块的 IndexedDB 并存，互不影响）。
 * 配置：bcrf_settings / 统计：bcrf_stats / 观察日志：bcrf_log
 */

const FILTER_STORAGE = {
  settings: 'bcrf_settings',
  stats: 'bcrf_stats',
  log: 'bcrf_log',
  videos: 'bcrf_videos'
};

const DEFAULT_FILTER_SETTINGS = {
  enabled: false, // 默认不启动：首页过滤、卡片操作、视频页/评论区增强全部关闭，由左下角控件开启
  observationMode: true, // 观察模式：只记录不隐藏（用户先观察再决定开启过滤）
  hideAds: true,
  hideBlockedCreators: true,
  hideRejectedTags: true,
  theme: 'auto', // 学习空间主题：auto / light / dark
  rejectTags: ['娱乐', '搞笑', '直播', '营销', '明星', '短剧', '游戏'],
  blockedCreators: [], // [{mid, name, reason, createdAt}]
  videoTags: {} // bvid -> {tags: [], updatedAt}
};

// 拒绝标签空间化（V0.3.2）：
// 旧格式字符串 → {tag, scope:'global'}；新格式 {tag, scope:'global'} 或
// {tag, scope:'space', spaceIds:[...]}。同一标签只保留一条条目（scope 决定生效范围）。
function normalizeRejectTag(t) {
  if (typeof t === 'string') return { tag: String(t).trim(), scope: 'global' };
  if (t && typeof t === 'object') {
    const tag = String(t.tag || '').trim();
    if (!tag) return null;
    if (t.scope === 'space') {
      const spaceIds = [...new Set((Array.isArray(t.spaceIds) ? t.spaceIds : []).map(String).filter(Boolean))];
      if (!spaceIds.length) return { tag, scope: 'global' }; // 无指定空间 → 退化为全局
      return { tag, scope: 'space', spaceIds };
    }
    return { tag, scope: 'global' };
  }
  return null;
}

function normalizeRejectTags(list) {
  const out = [];
  const seen = new Set();
  for (const t of list || []) {
    const e = normalizeRejectTag(t);
    if (!e) continue;
    const key = e.scope === 'global' ? e.tag : e.tag + '\u0000' + [...e.spaceIds].sort().join('\u0001');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

const DEFAULT_FILTER_STATS = {
  date: '',
  discovered: 0,
  hidden: 0,
  hiddenByCreator: 0,
  hiddenByTag: 0,
  hiddenByAd: 0,
  kept: 0,
  manualHidden: 0,
  totalDiscovered: 0,
  totalHidden: 0
};

const FILTER_LOG_LIMIT = 300;
const BILI_TAG_API = 'https://api.bilibili.com/x/tag/archive/tags';
const BILI_VIEW_DETAIL_API = 'https://api.bilibili.com/x/web-interface/view/detail';
const BILI_VIEW_API = 'https://api.bilibili.com/x/web-interface/view';
const BILI_FETCH_TIMEOUT = 8000;

// B 站视频标签内存缓存（bvid -> {tags, t}），SW 重启后失效，会重新拉取
const biliTagCache = new Map();
let biliCookieWarmed = false;
let enrichingTags = false;

// 预热 B 站 Cookie（buvid 等）：先访问一次 B 站首页，让浏览器种下 Cookie，
// 之后带 Cookie 请求接口可避开 -400/-412 风控
async function warmBiliCookies() {
  if (biliCookieWarmed) return;
  try {
    await fetch('https://www.bilibili.com/', { credentials: 'include' });
  } catch (e) { /* 预热失败不阻断主流程 */ }
  biliCookieWarmed = true;
}

function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

async function getFilterSettings() {
  const s = (await chrome.storage.local.get(FILTER_STORAGE.settings))[FILTER_STORAGE.settings];
  if (!s) {
    const def = Object.assign({}, DEFAULT_FILTER_SETTINGS);
    def.rejectTags = normalizeRejectTags(def.rejectTags);
    return def;
  }
  const merged = Object.assign({}, DEFAULT_FILTER_SETTINGS, s);
  // 拒绝标签归一化（旧字符串 → 全局对象；空间条目缺省兜底），变化时持久化
  const rt = normalizeRejectTags(merged.rejectTags);
  if (rt.length !== (merged.rejectTags || []).length || JSON.stringify(rt) !== JSON.stringify(merged.rejectTags)) {
    merged.rejectTags = rt;
    await saveFilterSettings(merged);
  }
  // 一次性迁移：老版本默认开启的安装，升级后强制关闭（标记避免重复执行）
  if (!merged.__offByDefaultV30) {
    merged.enabled = false;
    merged.__offByDefaultV30 = true;
    await saveFilterSettings(merged);
  }
  return merged;
}

async function saveFilterSettings(settings) {
  await chrome.storage.local.set({ [FILTER_STORAGE.settings]: settings });
  return settings;
}

async function getFilterStats() {
  let s = (await chrome.storage.local.get(FILTER_STORAGE.stats))[FILTER_STORAGE.stats];
  const today = todayStr();
  if (!s) {
    s = Object.assign({}, DEFAULT_FILTER_STATS, { date: today });
    await chrome.storage.local.set({ [FILTER_STORAGE.stats]: s });
    return s;
  }
  if (s.date !== today) {
    // 跨天：当日计数清零，累计值保留
    s = Object.assign({}, DEFAULT_FILTER_STATS, {
      date: today,
      totalDiscovered: s.totalDiscovered || 0,
      totalHidden: s.totalHidden || 0
    });
    await chrome.storage.local.set({ [FILTER_STORAGE.stats]: s });
  }
  return s;
}

async function getFilterLog() {
  return (await chrome.storage.local.get(FILTER_STORAGE.log))[FILTER_STORAGE.log] || [];
}

async function getLearningVideos() {
  return (await chrome.storage.local.get(FILTER_STORAGE.videos))[FILTER_STORAGE.videos] || {};
}

async function saveLearningVideos(map) {
  await chrome.storage.local.set({ [FILTER_STORAGE.videos]: map });
  return map;
}

async function updateFilterBadge() {
  try {
    const stats = await getFilterStats();
    if (stats.hidden > 0) {
      await chrome.action.setBadgeBackgroundColor({ color: '#fb7299' });
      await chrome.action.setBadgeText({ text: String(stats.hidden) });
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }
  } catch (e) { /* 忽略：部分环境不支持 */ }
}

async function handleGetFilterState() {
  const [settings, stats] = await Promise.all([getFilterSettings(), getFilterStats()]);
  updateFilterBadge(); // 页面加载时顺带同步角标（跨天/清空统计后归零）
  return { ok: true, settings, stats };
}

async function handleUpdateFilterSettings(msg) {
  const settings = await getFilterSettings();
  const patch = msg.patch || {};
  for (const k of Object.keys(DEFAULT_FILTER_SETTINGS)) {
    if (patch[k] !== undefined) settings[k] = patch[k];
  }
  await saveFilterSettings(settings);
  return { ok: true, settings };
}

async function handleAddRejectTag(msg) {
  const settings = await getFilterSettings();
  const tag = String(msg.tag || '').trim();
  if (!tag) return { error: '标签不能为空' };
  // spaceIds 有值 → 指定空间（可多个）；无值 → 全局（所有空间）
  const spaceIds = Array.isArray(msg.spaceIds)
    ? [...new Set(msg.spaceIds.map(String).filter(Boolean))]
    : [];
  const entry = spaceIds.length ? { tag, scope: 'space', spaceIds } : { tag, scope: 'global' };
  const idx = settings.rejectTags.findIndex((t) => {
    const e = normalizeRejectTag(t);
    return !!e && e.tag === tag;
  });
  if (idx >= 0) settings.rejectTags[idx] = entry;
  else settings.rejectTags.push(entry);
  settings.rejectTags = normalizeRejectTags(settings.rejectTags);
  await saveFilterSettings(settings);
  return { ok: true, settings };
}

async function handleRemoveRejectTag(msg) {
  const settings = await getFilterSettings();
  const tag = String(msg.tag || '');
  settings.rejectTags = settings.rejectTags.filter((t) => {
    const e = normalizeRejectTag(t);
    return !e || e.tag !== tag;
  });
  await saveFilterSettings(settings);
  return { ok: true, settings };
}

async function handleAddBlockedCreator(msg) {
  const settings = await getFilterSettings();
  const mid = String(msg.mid || '').trim();
  const name = String(msg.name || '').slice(0, 80);
  const reason = String(msg.reason || '').slice(0, 200);
  if (!mid && !name) return { error: '缺少 UP 主 mid 或昵称' };
  const existing = settings.blockedCreators.find((c) =>
    (mid && String(c.mid) === mid) || (!mid && c.name && name && c.name === name)
  );
  if (existing) {
    // 已存在：允许更新昵称/原因
    if (name) existing.name = name;
    if (reason) existing.reason = reason;
    await saveFilterSettings(settings);
    return { ok: true, existed: true, settings };
  }
  settings.blockedCreators.push({ mid, name, reason, createdAt: Date.now() });
  await saveFilterSettings(settings);
  return { ok: true, existed: false, settings };
}

async function handleRemoveBlockedCreator(msg) {
  const settings = await getFilterSettings();
  const mid = String(msg.mid || '');
  settings.blockedCreators = settings.blockedCreators.filter((c) => String(c.mid) !== mid);
  await saveFilterSettings(settings);
  return { ok: true, settings };
}

async function handleSetVideoTag(msg) {
  const settings = await getFilterSettings();
  const bvid = String(msg.bvid || '').trim(); // BV 号大小写敏感，保持原样
  const tag = String(msg.tag || '').trim();
  if (!bvid || !tag) return { error: '缺少 bvid 或标签' };
  const cur = settings.videoTags[bvid] || { tags: [], updatedAt: 0 };
  const set = new Set(cur.tags);
  const action = msg.action === 'remove' ? 'remove' : 'add';
  let changed = false;
  if (action === 'add' && !set.has(tag)) { set.add(tag); changed = true; }
  if (action === 'remove' && set.has(tag)) { set.delete(tag); changed = true; }
  if (!changed) return { ok: true, settings };
  if (set.size) {
    settings.videoTags[bvid] = { tags: [...set], updatedAt: Date.now() };
  } else {
    delete settings.videoTags[bvid];
  }
  await saveFilterSettings(settings);
  return { ok: true, settings };
}

async function handleRecordFilterEvents(msg) {
  const events = Array.isArray(msg.events) ? msg.events : [];
  if (!events.length) return { ok: true };
  const stats = await getFilterStats();
  const log = await getFilterLog();
  const videos = await getLearningVideos();
  let hiddenToday = stats.hidden;
  for (const ev of events) {
    if (!ev || !ev.action) continue;
    stats.discovered++;
    stats.totalDiscovered++;
    const reasons = Array.isArray(ev.reasons) ? ev.reasons : [];
    if (ev.action === 'hidden') {
      stats.hidden++;
      stats.totalHidden++;
      if (reasons.includes('creator')) stats.hiddenByCreator++;
      if (reasons.includes('tag')) stats.hiddenByTag++;
      if (reasons.includes('ad')) stats.hiddenByAd++;
      if (reasons.includes('manual')) stats.manualHidden++;
    } else {
      stats.kept++;
    }
    log.unshift({
      time: Date.now(),
      bvid: String(ev.bvid || ''),
      title: String(ev.title || '').slice(0, 120),
      creatorMid: String(ev.creatorMid || ''),
      creatorName: String(ev.creatorName || '').slice(0, 80),
      reasons,
      action: ev.action
    });

    // 学习视频池：仅保留"通过过滤"的视频；被过滤或命中规则后移出
    if (ev.action === 'kept' && reasons.length === 0 && ev.bvid) {
      const prev = videos[ev.bvid];
      const now = Date.now();
      videos[ev.bvid] = Object.assign({}, prev || {}, {
        bvid: ev.bvid,
        title: String(ev.title || (prev && prev.title) || ''),
        cover: String(ev.cover || (prev && prev.cover) || ''),
        creatorMid: String(ev.creatorMid || (prev && prev.creatorMid) || ''),
        creatorName: String(ev.creatorName || (prev && prev.creatorName) || ''),
        duration: String(ev.duration || (prev && prev.duration) || ''),
        playText: String(ev.playText || (prev && prev.playText) || ''),
        firstSeen: prev && prev.firstSeen ? prev.firstSeen : now,
        lastSeen: now
      });
    } else if (ev.bvid && videos[ev.bvid]) {
      delete videos[ev.bvid]; // 已被过滤/命中规则，不再属于学习池
    }
  }
  if (log.length > FILTER_LOG_LIMIT) log.length = FILTER_LOG_LIMIT;
  await chrome.storage.local.set({ [FILTER_STORAGE.stats]: stats, [FILTER_STORAGE.log]: log, [FILTER_STORAGE.videos]: videos });
  if (stats.hidden !== hiddenToday) updateFilterBadge();
  return { ok: true, stats };
}

async function handleGetLearningVideos(msg) {
  const videos = await getLearningVideos();
  const settings = await getFilterSettings();
  const videoTags = settings.videoTags || {};
  const rejectTags = settings.rejectTags || [];
  const query = String(msg.query || '').trim().toLowerCase();
  const tag = String(msg.tag || '').trim();
  let list = Object.values(videos);
  if (query) {
    list = list.filter((v) =>
      (v.title || '').toLowerCase().includes(query) ||
      (v.creatorName || '').toLowerCase().includes(query) ||
      (v.bvid || '').toLowerCase().includes(query)
    );
  }
  if (tag && tag !== '全部') {
    list = list.filter((v) => {
      const tags = ((videoTags[v.bvid] || {}).tags) || [];
      return tags.includes(tag);
    });
  }
  list = list.map((v) => Object.assign({}, v, {
    tags: (videoTags[v.bvid] || {}).tags || [],
    nativeTags: v.nativeTags || []
  }));
  // 先为每个视频匹配空间（拒绝标签过滤需要空间上下文：全局标签处处生效，空间标签仅对应空间生效）
  const spaces = await getSpaces();
  for (const v of list) {
    const m = matchVideoSpace(spaces, '', [...(v.tags || []), ...(v.nativeTags || [])]);
    v.spaceId = m.space.id;
    v.spaceName = m.space.name;
    v.spaceIcon = m.space.icon || '';
    v.spaceMatched = m.matched;
  }
  // 静默隐藏：命中拒绝标签（全局，或标签所属空间 == 视频空间）→ 不返回
  const before = list.length;
  list = list.filter((v) => !videoMatchesReject(v, rejectTags));
  const hiddenCount = before - list.length;
  // 空间规则（V0.3X）：视频命中某空间后，若 bvid 或 UP 主在该空间黑名单中 → 不返回
  const spaceFiltered = [];
  let spaceHiddenCount = 0;
  for (const v of list) {
    const sp = (spaces || []).find((x) => x.id === v.spaceId) || { videoBlacklist: [], creatorBlacklist: [] };
    const inVideoBlack = (sp.videoBlacklist || []).some((b) => String(b.bvid) === String(v.bvid));
    const inCreatorBlack = (sp.creatorBlacklist || []).some((c) => c.mid && String(c.mid) === String(v.creatorMid));
    if (inVideoBlack || inCreatorBlack) {
      spaceHiddenCount += 1;
      continue;
    }
    spaceFiltered.push(v);
  }
  list = spaceFiltered;
  list.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
  // 后台渐进补拉缺失的 B 站原生标签，完成后经 storage 变更让页面刷新
  enrichNativeTagsForPool(videos);
  return { ok: true, videos: list, hiddenCount, spaceHiddenCount };
}

function videoMatchesReject(v, rejectTags) {
  if (!rejectTags || !rejectTags.length) return false;
  const tags = new Set([...(v.tags || []), ...(v.nativeTags || [])]);
  const spaceId = String(v.spaceId || 'default');
  return rejectTags.some((t) => {
    const e = normalizeRejectTag(t);
    if (!e || !tags.has(e.tag)) return false;
    if (e.scope === 'space' && !(e.spaceIds || []).includes(spaceId)) return false;
    return true;
  });
}

// 后台补拉学习池中缺失的原生标签（并发 3，避免请求风暴）
async function enrichNativeTagsForPool(videos) {
  if (enrichingTags) return;
  enrichingTags = true;
  try {
    const missing = Object.values(videos).filter((v) => v.bvid && !(v.nativeTags && v.nativeTags.length));
    let i = 0;
    const worker = async () => {
      while (i < missing.length) {
        const v = missing[i++];
        try {
          await handleGetVideoNativeTags({ bvid: v.bvid });
        } catch (e) { /* 单个失败不影响其他 */ }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
  } finally {
    enrichingTags = false;
  }
}

async function handleGetVideoNativeTags(msg) {
  const bvid = String(msg.bvid || '').trim(); // BV 号大小写敏感，保持原样
  if (!bvid) return { error: '缺少 bvid' };
  const cached = biliTagCache.get(bvid);
  if (cached && Date.now() - cached.t < 10 * 60 * 1000) return { ok: true, tags: cached.tags };
  await warmBiliCookies();
  let tags = [];
  let archiveOk = false; // 标签接口明确返回成功（即使为空）
  const errors = [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BILI_FETCH_TIMEOUT);
  const errMsg = (e) => String((e && e.name === 'AbortError') ? '超时' : ((e && e.message) || e));
  const fetchJson = async (url) => {
    const resp = await fetch(url, {
      credentials: 'include', // 带上 B 站 Cookie，规避风控
      signal: controller.signal,
      headers: { 'Referer': 'https://www.bilibili.com/video/' + bvid }
    });
    const ct = resp.headers.get('content-type') || '';
    if (!ct.includes('json')) {
      const e = new Error('非 JSON（风控页面）');
      e.isHtml = true;
      throw e;
    }
    return resp.json();
  };

  // 1) 标签接口
  try {
    const data = await fetchJson(BILI_TAG_API + '?bvid=' + encodeURIComponent(bvid));
    if (data && data.code === 0 && Array.isArray(data.data)) {
      archiveOk = true;
      tags = data.data.map((t) => ({ tag_id: t.tag_id, name: String(t.tag_name || '') })).filter((t) => t.name).slice(0, 20);
    } else {
      errors.push('标签接口 ' + String((data && data.message) || (data && data.code) || '异常'));
    }
  } catch (e) { errors.push('标签接口 ' + errMsg(e)); }

  // 2) 视频详情接口的 Tags 字段
  if (!tags.length) {
    try {
      const d = await fetchJson(BILI_VIEW_DETAIL_API + '?bvid=' + encodeURIComponent(bvid));
      if (d && d.code === 0 && d.data && Array.isArray(d.data.Tags)) {
        tags = d.data.Tags.map((t) => ({ tag_id: t.tag_id, name: String(t.tag_name || '') })).filter((t) => t.name).slice(0, 20);
      } else {
        errors.push('详情接口 ' + String((d && d.code) || '异常'));
      }
    } catch (e) { errors.push('详情接口 ' + errMsg(e)); }
  }

  // 3) 分区名（view 接口）
  if (!tags.length) {
    try {
      const v = await fetchJson(BILI_VIEW_API + '?bvid=' + encodeURIComponent(bvid));
      if (v && v.code === 0 && v.data && v.data.tname) {
        tags = [{ tag_id: 0, name: String(v.data.tname) }];
      } else {
        errors.push('分区接口 ' + String((v && v.code) || '异常'));
      }
    } catch (e) { errors.push('分区接口 ' + errMsg(e)); }
  }

  // 4) 视频页 meta keywords（最后兜底）
  if (!tags.length) {
    try {
      const page = await fetch('https://www.bilibili.com/video/' + encodeURIComponent(bvid), {
        credentials: 'include',
        signal: controller.signal,
        headers: { 'Accept': 'text/html', 'Referer': 'https://www.bilibili.com/' }
      });
      const html = await page.text();
      const m = html.match(/<meta name="keywords" content="([^"]+)"/i);
      const init = html.match(/window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\})\s*<\/script>/);
      let tname = '';
      if (init) {
        try {
          const st = JSON.parse(init[1]);
          tname = (st.videoData && st.videoData.tname) || '';
        } catch (e) { /* 解析失败忽略 */ }
      }
      if (m && m[1]) {
        tags = m[1].split(',').map((s) => s.trim()).filter(Boolean).slice(0, 20).map((n) => ({ tag_id: 0, name: n }));
      } else if (tname) {
        tags = [{ tag_id: 0, name: tname }];
      } else {
        errors.push('页面无 keywords');
      }
    } catch (e) { errors.push('页面 ' + errMsg(e)); }
  }
  clearTimeout(timer);

  // 标签接口明确成功但确实没有标签 → 视为"暂无标签"；否则有错误原因
  const err = tags.length ? '' : (archiveOk ? '' : errors.join('；'));
  // 仅在成功（有标签）或确实无标签时缓存；接口报错不缓存，允许立即重试
  if (!err || tags.length) biliTagCache.set(bvid, { tags, t: Date.now() });
  // 把原生标签写入视频记录，学习空间后续直接展示，不用重复请求
  try {
    const videos = await getLearningVideos();
    if (videos[bvid]) {
      videos[bvid].nativeTags = tags.map((t) => t.name);
      await saveLearningVideos(videos);
    }
  } catch (e) { /* 忽略 */ }
  return { ok: true, tags, error: err };
}

// 内容脚本在页面上下文获取到标签后写入学习记录（带用户 Cookie，绕开 SW 风控）
async function handleSaveVideoNativeTags(msg) {
  const bvid = String(msg.bvid || '').trim(); // BV 号大小写敏感，保持原样
  if (!bvid) return { error: '缺少 bvid' };
  const names = (Array.isArray(msg.tags) ? msg.tags : [])
    .map((t) => String(t || '').trim()).filter(Boolean);
  if (!names.length) return { ok: true };
  const videos = await getLearningVideos();
  if (videos[bvid]) {
    videos[bvid].nativeTags = [...new Set(names)];
    await saveLearningVideos(videos);
  }
  biliTagCache.set(bvid, { tags: names.map((n) => ({ tag_id: 0, name: n })), t: Date.now() });
  return { ok: true };
}

async function handleUpdateVideoLocal(msg) {
  const bvid = String(msg.bvid || '').trim(); // BV 号大小写敏感，保持原样
  if (!bvid) return { error: '缺少 bvid' };
  const videos = await getLearningVideos();
  const prev = videos[bvid] || { bvid };
  if (msg.rating !== undefined) {
    const r = Number(msg.rating);
    prev.rating = Number.isFinite(r) && r >= 1 && r <= 5 ? r : null;
  }
  if (msg.note !== undefined) {
    prev.note = String(msg.note || '').slice(0, 300);
  }
  prev.updatedAt = Date.now();
  videos[bvid] = prev;
  await saveLearningVideos(videos);
  return { ok: true, video: prev };
}

async function handleRemoveLearningVideo(msg) {
  const bvid = String(msg.bvid || '').trim(); // BV 号大小写敏感，保持原样
  if (!bvid) return { error: '缺少 bvid' };
  const videos = await getLearningVideos();
  delete videos[bvid];
  await saveLearningVideos(videos);
  return { ok: true };
}

async function handleGetFilterLog(msg) {
  const log = await getFilterLog();
  const limit = Math.min(Number(msg.limit) || 100, FILTER_LOG_LIMIT);
  return { ok: true, log: log.slice(0, limit) };
}

async function handleClearFilterLog() {
  await chrome.storage.local.set({ [FILTER_STORAGE.log]: [] });
  return { ok: true };
}

async function handleResetFilterStats() {
  const today = todayStr();
  const stats = Object.assign({}, DEFAULT_FILTER_STATS, { date: today });
  await chrome.storage.local.set({ [FILTER_STORAGE.stats]: stats });
  await updateFilterBadge();
  return { ok: true, stats };
}

async function handleExportFilterConfig() {
  const [settings, stats] = await Promise.all([getFilterSettings(), getFilterStats()]);
  return {
    ok: true,
    data: {
      app: 'bilibili-learning-filter',
      version: 2,
      exportedAt: new Date().toISOString(),
      settings: {
        rejectTags: normalizeRejectTags(settings.rejectTags),
        blockedCreators: settings.blockedCreators,
        videoTags: settings.videoTags
      },
      stats
    }
  };
}

async function handleImportFilterConfig(msg) {
  const data = msg.data || {};
  const incoming = data.settings || {};
  const settings = await getFilterSettings();
  const count = { rejectTags: 0, blockedCreators: 0, videoTags: 0 };

  // 拒绝标签：并集（按标签去重，已存在跳过；旧格式字符串按全局处理）
  const rtMap = new Map();
  for (const t of normalizeRejectTags(settings.rejectTags)) rtMap.set(t.tag, t);
  for (const t of (Array.isArray(incoming.rejectTags) ? incoming.rejectTags : [])) {
    const e = normalizeRejectTag(t);
    if (!e) continue;
    if (!rtMap.has(e.tag)) { rtMap.set(e.tag, e); count.rejectTags++; }
  }
  settings.rejectTags = [...rtMap.values()];

  // UP 主黑名单：按 mid 去重，已存在跳过
  const byMid = new Map(settings.blockedCreators.map((c) => [String(c.mid), c]));
  for (const c of (Array.isArray(incoming.blockedCreators) ? incoming.blockedCreators : [])) {
    if (!c || !c.mid) continue;
    const mid = String(c.mid);
    if (!byMid.has(mid)) {
      byMid.set(mid, {
        mid,
        name: String(c.name || ''),
        reason: String(c.reason || ''),
        createdAt: c.createdAt || Date.now()
      });
      count.blockedCreators++;
    }
  }
  settings.blockedCreators = [...byMid.values()];

  // 视频标签：按 bvid 合并
  const vt = settings.videoTags;
  for (const [bvid, v] of Object.entries(incoming.videoTags || {})) {
    if (!v || !Array.isArray(v.tags)) continue;
    const cur = new Set((vt[bvid] && vt[bvid].tags) || []);
    for (const t of v.tags) {
      const s = String(t || '').trim();
      if (s && !cur.has(s)) { cur.add(s); count.videoTags++; }
    }
    if (cur.size) vt[bvid] = { tags: [...cur], updatedAt: Date.now() };
  }

  await saveFilterSettings(settings);
  return { ok: true, count, settings };
}

/* ================= AI 分析模块（AI Analyzer v0.1） =================
 * 设计（V0.35）：AI 只做"判断"，插件程序负责"执行"。
 * - 数据采集 / DeepSeek 调用 / 结果校验 全部在 extension/ai/ai-core.js
 * - 分析结果写入 ai_analyses（IndexedDB v2 新增存储）
 * - 可选：把 AI 建议写入 records（source='ai' + confidence），
 *   不计入用户信誉/评论质量（computeSpaceReputation / computeCommentQuality 已过滤）
 * - API Key 存 chrome.storage.local（ai_settings），完全本地，不传服务器
 */

const AI_STORAGE_KEY = 'ai_settings';
const DEFAULT_AI_SETTINGS = {
  apiKey: '',
  model: 'deepseek-v4-flash',
  baseUrl: 'https://api.deepseek.com',
  maxComments: 100,
  maxTokens: 20000,
  confidenceMin: 0.6,
  writeAiRecords: true
};

async function getAiSettings() {
  const s = (await chrome.storage.local.get(AI_STORAGE_KEY))[AI_STORAGE_KEY] || {};
  return Object.assign({}, DEFAULT_AI_SETTINGS, s || {});
}

async function saveAiSettings(patch) {
  const cur = await getAiSettings();
  const next = Object.assign({}, cur, patch || {});
  await chrome.storage.local.set({ [AI_STORAGE_KEY]: next });
  return next;
}

async function saveAiAnalysis(entry) {
  await put('ai_analyses', entry);
  return entry;
}

async function getAiAnalyses(bvid) {
  const list = bvid
    ? await getAllByIndex('ai_analyses', 'target_id', String(bvid))
    : await getAll('ai_analyses');
  return list.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
}

// 把 AI 建议写入 records（source='ai'）：仅当 AI 置信度 >= 阈值。
// 由插件执行（Validator → ActionExecutor），AI 不直接写库。
async function materializeAiRecords(analysis, comments, spaceId, model, videoId) {
  const byRpid = new Map((comments || []).map((c) => [c.rpid, c]));
  const tags = await getAll('tags');
  const tagIdByName = new Map(tags.map((t) => [t.name, t.tag_id]));
  const settings = await getAiSettings();
  const minConf = Math.max(0, Math.min(1, Number(settings.confidenceMin) || 0));
  const now = Date.now();
  let written = 0;
  for (const item of (analysis.comment_analysis || [])) {
    const c = byRpid.get(item.rpid);
    if (!c) continue;
    const uid = String(c.mid || '');
    if (!uid) continue;
    const existingUser = await get('users', uid);
    await put('users', existingUser || {
      user_id: uid,
      nickname: String(c.uname || ''),
      avatar: String(c.avatar || ''),
      first_seen: now,
      last_seen: now
    });
    const existingComment = await get('comments', c.rpid);
    if (!existingComment) {
      await put('comments', {
        comment_id: c.rpid,
        video_id: String(videoId || ''),
        user_id: uid,
        content: String(c.content || ''),
        time: now
      });
    }
    for (const t of item.tags || []) {
      const tagId = tagIdByName.get(String(t.name || ''));
      if (!tagId) continue;
      const confidence = Number(t.confidence) || 0;
      if (confidence < minConf) continue;
      const recordId = `${spaceId}_ai_${c.rpid}_${tagId}`;
      const rec = await get('records', recordId);
      if (rec) continue;
      await put('records', {
        record_id: recordId,
        creator_id: 'ai',
        target_user_id: uid,
        comment_id: c.rpid,
        tag_id: tagId,
        space_id: spaceId,
        strength: 2,
        create_time: now,
        exported_by: 'ai',
        source: 'ai',
        confidence,
        model: String(model || '')
      });
      written++;
    }
  }
  return written;
}

async function handleAiAnalyzeVideo(msg) {
  const settings = await getAiSettings();
  const apiKey = String(msg.apiKey || settings.apiKey || '').trim();
  if (!apiKey) return { error: '未配置 DeepSeek API Key（请在 AI 分析页填写并保存）' };
  const bvid = String(msg.bvid || '').trim();
  if (!bvid) return { error: '缺少 bvid' };
  const partIndex = Math.max(1, Number(msg.partIndex) || 1);
  const maxComments = Math.max(1, Number(msg.maxComments) || settings.maxComments || 100);
  const model = String(msg.model || settings.model || AICore.DEFAULT_MODEL);
  const baseUrl = String(msg.baseUrl || settings.baseUrl || AICore.DEEPSEEK_BASE);

  const bili = AICore.createBiliClient({});
  const result = await AICore.runAnalysis({
    bvid,
    partIndex,
    maxComments,
    apiKey,
    model,
    baseUrl,
    maxTokens: Number(settings.maxTokens) || 20000,
    bili,
    // 先用真实分区名/标签匹配空间，再把它放进 Prompt
    resolveSpace: async ({ video, tags }) => {
      const spaces = await getSpaces();
      return matchVideoSpace(spaces, video.tname, tags).space;
    }
  });

  // 保存 AI 分析记录（结构化 JSON，可追溯 prompt 版本与模型）
  const analysisId = `ai_${bvid}_p${result.part.page}_${Date.now()}`;
  const entry = {
    analysis_id: analysisId,
    target_type: 'video',
    target_id: bvid,
    part_index: result.part.page,
    cid: result.part.cid,
    space_id: String((result.space && result.space.id) || 'default'),
    // 分析时使用的评价标准（空间自定义标准 + 严格度），历史可追溯
    evaluation: {
      criteria: String((result.space && result.space.aiCriteria) || ''),
      strictness: [1, 2, 3, 4, 5].includes(Number(result.space && result.space.aiStrictness))
        ? Number(result.space && result.space.aiStrictness)
        : 3
    },
    model,
    prompt_version: result.promptVersion,
    result: result.analysis,
    usage: result.usage || {},
    meta: {
      bvid,
      title: result.video.title,
      partName: result.part.part,
      commentCount: result.comments.length,
      allCommentCount: result.allCommentCount,
      tags: result.tags || [],
      up: result.video.owner,
      subtitle: result.subtitle || { ok: false, error: '' },
      // 分析用评论快照（用于历史查看时还原表格；内容截断控制体积）
      comments: result.comments.map((c) => ({
        rpid: c.rpid,
        mid: c.mid,
        uname: c.uname,
        ctime: c.ctime,
        like: c.like,
        content: String(c.content || '').slice(0, 300)
      }))
    },
    created_at: Date.now()
  };
  await saveAiAnalysis(entry);

  let recordsWritten = 0;
  const writeAiRecords = msg.writeAiRecords !== undefined ? !!msg.writeAiRecords : !!settings.writeAiRecords;
  if (writeAiRecords) {
    recordsWritten = await materializeAiRecords(
      result.analysis,
      result.comments,
      String((result.space && result.space.id) || 'default'),
      model,
      bvid
    );
  }

  return {
    ok: true,
    analysisId,
    space: normalizeSpace(result.space || { id: 'default' }),
    video: result.video,
    part: result.part,
    tags: result.tags,
    commentCount: result.comments.length,
    allCommentCount: result.allCommentCount,
    analysis: result.analysis,
    evaluation: entry.evaluation,
    subtitle: result.subtitle || { ok: false, error: '' },
    comments: result.comments.map((c) => ({
      rpid: c.rpid,
      mid: c.mid,
      uname: c.uname,
      ctime: c.ctime,
      like: c.like,
      content: String(c.content || '')
    })),
    usage: result.usage,
    chunkCount: result.chunkCount,
    errors: result.errors || [],
    recordsWritten
  };
}

async function handleAiGetAnalyses(msg) {
  const list = await getAiAnalyses(msg.bvid ? String(msg.bvid) : '');
  return { ok: true, list };
}

async function handleAiDeleteAnalysis(msg) {
  const id = String(msg.analysisId || '');
  if (!id) return { error: '缺少 analysisId' };
  await del('ai_analyses', id);
  return { ok: true };
}

/* ================= AI 刷视频任务（Auto Browse v0.3 / AI Agent） =================
 * V0.35 十六/十九/二十：Task 由用户创建，带 limits（max_videos / max_comments_per_video /
 * max_tokens / max_duration_minutes），AI 只返回"判断"（next_video / stop），
 * 执行、跳转、停止都由插件程序完成。
 *
 * 视频来源：B 站首页推荐流（x/web-interface/wbi/index/top/feed/rcmd）。
 * 筛选约束：
 *   1. 限制分区：task.partition 命中视频 tname 才处理；
 *   2. 空间内未拉黑：视频黑名单 / UP 主黑名单 / 排除关键词；
 *   3. 在该空间下可正常显示：非默认空间且配置了匹配关键词时，视频需命中空间。
 * 驱动方式：AI 页轮询 AI_TASK_STEP（每 3s 一步，每步处理一个视频）；
 *   页面关闭则暂停，重新打开可继续（记录全部持久化在 chrome.storage.local）。
 */

const AI_TASK_STORAGE_KEY = 'ai_tasks';
let aiTaskProcessing = false; // 防止页面轮询与手动操作并发处理同一步

async function getAiTasks() {
  return (await chrome.storage.local.get(AI_TASK_STORAGE_KEY))[AI_TASK_STORAGE_KEY] || [];
}

async function saveAiTasks(list) {
  await chrome.storage.local.set({ [AI_TASK_STORAGE_KEY]: list });
  return list;
}

// 视频是否允许在目标空间"正常显示"（未被拉黑 + 未被排除 + 命中空间关键词）
function isVideoAllowedInSpace(space, video, tags) {
  const bvid = String((video && video.bvid) || '');
  if ((space.videoBlacklist || []).some((b) => String(b.bvid || '').toLowerCase() === bvid.toLowerCase())) {
    return { ok: false, reason: '视频在空间黑名单' };
  }
  const mid = String((video && video.owner && video.owner.mid) || '');
  if ((space.creatorBlacklist || []).some((c) => String(c.mid || '') === mid)) {
    return { ok: false, reason: 'UP 主在空间黑名单' };
  }
  const pool = [String((video && video.tname) || ''), ...(tags || [])].filter(Boolean);
  const hay = pool.join('|');
  if ((space.excludedKeywords || []).some((k) => k && hay.includes(k))) {
    return { ok: false, reason: '命中空间排除关键词' };
  }
  if (space.id !== 'default' && (space.includedKeywords || []).length) {
    if (!(space.includedKeywords || []).some((k) => k && hay.includes(k))) {
      return { ok: false, reason: '未命中空间匹配关键词' };
    }
  }
  return { ok: true };
}

function emptyAiTaskUsage() {
  return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
}

function addUsage(a, b) {
  return {
    prompt_tokens: (a.prompt_tokens || 0) + (b.prompt_tokens || 0),
    completion_tokens: (a.completion_tokens || 0) + (b.completion_tokens || 0),
    total_tokens: (a.total_tokens || 0) + (b.total_tokens || 0)
  };
}

async function handleAiTaskCreate(msg) {
  const spaces = await getSpaces();
  const spaceId = String(msg.spaceId || 'default');
  const space = spaces.find((s) => s.id === spaceId) || normalizeSpace(DEFAULT_SPACE);
  const maxVideos = Math.max(1, Number(msg.maxVideos) || 5);
  const partitionInput = String(msg.partition || '').trim();
  // 限制分区：直接解析为 B 站频道（分区页 /c/<route>/），视频来源即该分区，无需事后按 tname 过滤
  const channel = partitionInput ? AICore.resolveChannel(partitionInput) : null;
  const task = {
    task_id: 'task_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    space_id: space.id,
    space_name: space.name,
    source: 'recommendation',
    partition: partitionInput, // 限制分区（空 = 不限；支持分区名 / slug / 分区页网址）
    channel, // {route, tid, name}：分区来源（null = 使用首页推荐流）
    analyzeComments: msg.analyzeComments !== false,
    limits: {
      max_videos: maxVideos,
      max_comments_per_video: Math.max(0, Number(msg.maxComments) || 100),
      max_tokens: Math.max(0, Number(msg.maxTokens) || 0), // 0 = 不限
      max_duration_minutes: Math.max(0, Number(msg.maxDuration) || 0) // 0 = 不限
    },
    status: 'idle',
    stopReason: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    startedAt: 0,
    finishedAt: 0,
    processed: [], // {bvid,title,partition,status,reason,analysisId,commentCount,taggedCount,recordsWritten,tokens,createdAt}
    usage: emptyAiTaskUsage(),
    skipped: 0,
    queue: [], // 当前推荐页候选（持久化，SW 重启不丢）
    seen: [], // 已入队/已处理的 bvid（跨页去重）
    cursor: { freshIdx: 1, channelPage: 1 } // freshIdx=推荐流游标；channelPage=分区页页码
  };
  const list = await getAiTasks();
  list.unshift(task);
  await saveAiTasks(list);
  return { ok: true, task };
}

async function handleAiTaskList() {
  const list = await getAiTasks();
  return { ok: true, tasks: list };
}

async function handleAiTaskGet(msg) {
  const list = await getAiTasks();
  const task = list.find((t) => t.task_id === String(msg.taskId || ''));
  if (!task) return { error: '任务不存在' };
  return { ok: true, task };
}

async function handleAiTaskStart(msg) {
  const list = await getAiTasks();
  const task = list.find((t) => t.task_id === String(msg.taskId || ''));
  if (!task) return { error: '任务不存在' };
  task.status = 'running';
  task.startedAt = task.startedAt || Date.now();
  task.stopReason = '';
  task.updatedAt = Date.now();
  await saveAiTasks(list);
  return processAiTaskStep(String(task.task_id));
}

async function handleAiTaskStep(msg) {
  return processAiTaskStep(String(msg.taskId || ''));
}

async function handleAiTaskStop(msg) {
  const list = await getAiTasks();
  const task = list.find((t) => t.task_id === String(msg.taskId || ''));
  if (!task) return { error: '任务不存在' };
  if (task.status === 'running') {
    task.status = 'paused';
    task.stopReason = '用户暂停';
    task.updatedAt = Date.now();
    await saveAiTasks(list);
  }
  return { ok: true, task };
}

async function handleAiTaskResume(msg) {
  const list = await getAiTasks();
  const task = list.find((t) => t.task_id === String(msg.taskId || ''));
  if (!task) return { error: '任务不存在' };
  if (task.status !== 'running') {
    task.status = 'running';
    task.stopReason = '';
    task.updatedAt = Date.now();
    await saveAiTasks(list);
    return processAiTaskStep(String(task.task_id));
  }
  return { ok: true, task };
}

async function handleAiTaskDelete(msg) {
  const id = String(msg.taskId || '');
  const list = await getAiTasks();
  const next = list.filter((t) => t.task_id !== id);
  if (next.length === list.length) return { error: '任务不存在' };
  await saveAiTasks(next);
  return { ok: true };
}

// 处理一个视频：拉取信息 → 分区/空间过滤 → DeepSeek 分析 → 保存记录
async function processCandidate(task, candidate) {
  const entry = {
    bvid: String(candidate.bvid || ''),
    title: String(candidate.title || ''),
    partition: '',
    status: 'error',
    reason: '',
    analysisId: '',
    commentCount: 0,
    taggedCount: 0,
    recordsWritten: 0,
    tokens: 0,
    createdAt: Date.now()
  };
  try {
    const spaces = await getSpaces();
    const space = spaces.find((s) => s.id === task.space_id) || normalizeSpace(DEFAULT_SPACE);
    const settings = await getAiSettings();
    const bili = AICore.createBiliClient({});
    const video = await bili.getVideoInfo(entry.bvid);
    entry.title = video.title;
    entry.partition = video.tname || '';
    const tags = await bili.getVideoTags(entry.bvid);
    // 约束 1：限制分区 —— 由视频来源保证（分区频道 /c/<route>/ 或推荐流）。
    // 扫描模式（只分析视频不分析评论）依赖 AI 字幕做内容定义：无字幕的视频跳过。
    const subtitle = await bili.getAiSubtitle(entry.bvid, video.pages[0] ? video.pages[0].cid : '');
    if (!task.analyzeComments && !(subtitle && subtitle.ok)) {
      entry.status = 'skipped';
      entry.reason = '无 AI 字幕（扫描模式跳过）';
      return { entry };
    }
    // 约束 2/3：空间黑名单 / 排除关键词 / 空间匹配
    const allow = isVideoAllowedInSpace(space, video, tags);
    if (!allow.ok) {
      entry.status = 'skipped';
      entry.reason = allow.reason;
      return { entry };
    }
    // AI 分析（视频内容 + 可选评论）
    const result = await AICore.runAnalysis({
      bvid: entry.bvid,
      partIndex: 1,
      video,
      tags,
      maxComments: task.limits.max_comments_per_video,
      analyzeComments: task.analyzeComments,
      apiKey: settings.apiKey,
      model: settings.model,
      baseUrl: settings.baseUrl,
      maxTokens: Number(settings.maxTokens) || 20000,
      bili,
      subtitle,
      space,
      onProgress: () => {}
    });
    const analysisId = `ai_${entry.bvid}_p${result.part.page}_${Date.now()}`;
    await saveAiAnalysis({
      analysis_id: analysisId,
      target_type: 'video',
      target_id: entry.bvid,
      part_index: result.part.page,
      cid: result.part.cid,
      space_id: space.id,
      evaluation: {
        criteria: String(space.aiCriteria || ''),
        strictness: [1, 2, 3, 4, 5].includes(Number(space.aiStrictness)) ? Number(space.aiStrictness) : 3
      },
      model: settings.model,
      prompt_version: result.promptVersion,
      result: result.analysis,
      usage: result.usage || {},
      meta: {
        bvid: entry.bvid,
        title: result.video.title,
        partName: result.part.part,
        commentCount: result.comments.length,
        allCommentCount: result.allCommentCount,
        tags: result.tags || [],
        up: result.video.owner,
        subtitle: result.subtitle || { ok: false, error: '' },
        comments: result.comments.map((c) => ({
          rpid: c.rpid, mid: c.mid, uname: c.uname, ctime: c.ctime, like: c.like,
          content: String(c.content || '').slice(0, 300)
        }))
      },
      created_at: Date.now()
    });
    let recordsWritten = 0;
    if (task.analyzeComments && settings.writeAiRecords) {
      recordsWritten = await materializeAiRecords(result.analysis, result.comments, space.id, settings.model, entry.bvid);
    }
    entry.status = 'ok';
    entry.analysisId = analysisId;
    entry.commentCount = result.comments.length;
    entry.taggedCount = (result.analysis.comment_analysis || []).length;
    entry.recordsWritten = recordsWritten;
    entry.tokens = (result.usage && result.usage.total_tokens) || 0;
    return { entry, usage: result.usage };
  } catch (e) {
    entry.status = 'error';
    entry.reason = String((e && e.message) || e).slice(0, 300);
    return { entry };
  }
}

// 任务步进：检查限制 → 取下一个候选 → 处理 → 持久化。每步只处理一个视频。
async function processAiTaskStep(taskId) {
  if (aiTaskProcessing) return { ok: true, note: 'busy' };
  aiTaskProcessing = true;
  try {
    const list = await getAiTasks();
    const task = list.find((t) => t.task_id === String(taskId || ''));
    if (!task) return { error: '任务不存在' };
    if (task.status !== 'running') return { ok: true, task, note: 'not-running' };

    // 限制：时长
    if (task.limits.max_duration_minutes > 0 && Date.now() - (task.startedAt || Date.now()) > task.limits.max_duration_minutes * 60000) {
      task.status = 'done';
      task.stopReason = '达到时长限制';
      task.finishedAt = Date.now();
      task.updatedAt = Date.now();
      await saveAiTasks(list);
      return { ok: true, task, note: 'done' };
    }
    // 限制：视频个数（已完成数）
    const doneCount = task.processed.filter((p) => p.status === 'ok').length;
    if (doneCount >= task.limits.max_videos) {
      task.status = 'done';
      task.stopReason = '达到视频个数限制（' + task.limits.max_videos + '）';
      task.finishedAt = Date.now();
      task.updatedAt = Date.now();
      await saveAiTasks(list);
      return { ok: true, task, note: 'done' };
    }
    // 限制：token
    if (task.limits.max_tokens > 0 && (task.usage.total_tokens || 0) >= task.limits.max_tokens) {
      task.status = 'done';
      task.stopReason = '达到 Token 限制';
      task.finishedAt = Date.now();
      task.updatedAt = Date.now();
      await saveAiTasks(list);
      return { ok: true, task, note: 'done' };
    }

    // 取下一个候选；队列空则拉下一页推荐
    let candidate = null;
    while (task.queue.length && !candidate) {
      candidate = task.queue.shift();
      if (!candidate || !candidate.bvid) candidate = null;
    }
    if (!candidate) {
      const bili = AICore.createBiliClient({});
      try {
        let page;
        if (task.channel && task.channel.tid) {
          // 限制分区：从分区频道页直接取该分区视频（天然满足分区约束）
          page = await bili.getChannelVideos({
            tid: task.channel.tid,
            route: task.channel.route,
            page: task.cursor.channelPage || 1
          });
          task.cursor.channelPage = (task.cursor.channelPage || 1) + 1;
        } else {
          page = await bili.getRecommendations({ freshIdx: task.cursor.freshIdx || 1 });
          task.cursor.freshIdx = (task.cursor.freshIdx || 1) + 1;
        }
        // 跨页去重
        const seenBv = new Set((task.seen || []).concat(task.processed.map((p) => p.bvid)));
        const fresh = (page || []).filter((p) => p && p.bvid && !seenBv.has(p.bvid));
        for (const p of fresh) seenBv.add(p.bvid);
        task.seen = [...seenBv];
        task.queue.push(...fresh);
      } catch (e) {
        task.status = 'error';
        task.stopReason = '推荐流获取失败：' + String((e && e.message) || e);
        task.finishedAt = Date.now();
        task.updatedAt = Date.now();
        await saveAiTasks(list);
        return { ok: true, task, note: 'error' };
      }
      if (!task.queue.length) {
        task.status = 'done';
        task.stopReason = task.channel ? '分区候选已去重完毕' : '推荐流已耗尽';
        task.finishedAt = Date.now();
        task.updatedAt = Date.now();
        await saveAiTasks(list);
        return { ok: true, task, note: 'done' };
      }
      candidate = task.queue.shift();
      if (!candidate || !candidate.bvid) {
        task.updatedAt = Date.now();
        await saveAiTasks(list);
        return { ok: true, task, note: 'empty-candidate' };
      }
    }

    const { entry, usage } = await processCandidate(task, candidate);
    task.processed.push(entry);
    if (entry.status !== 'ok') task.skipped = (task.skipped || 0) + 1;
    if (usage) task.usage = addUsage(task.usage, usage);
    task.updatedAt = Date.now();
    await saveAiTasks(list);
    return { ok: true, task, last: entry };
  } finally {
    aiTaskProcessing = false;
  }
}

/* ---------- 消息路由 ---------- */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handle(msg || {})
    .then((resp) => sendResponse(resp))
    .catch((err) => sendResponse({ error: String((err && err.message) || err) }));
  return true; // 异步响应
});

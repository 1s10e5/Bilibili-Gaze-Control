#!/usr/bin/env node
/**
 * 测试真实 background.js 的 handleGetLearningVideos：
 * 学习池中视频标签（本地 + B 站原生）命中任一拒绝标签 → 静默隐藏（不出现在返回列表）。
 * 用法：node scripts/test_background_filter.mjs
 */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const code = readFileSync(path.join(root, 'extension/background.js'), 'utf8')
  + '\nglobalThis.__bcrf_api = { handleGetLearningVideos, handleGetVideoNativeTags, handleSaveVideoNativeTags };';

const storage = {
  bcrf_settings: {
    enabled: true,
    observationMode: true,
    hideAds: true,
    hideBlockedCreators: true,
    hideRejectedTags: true,
    theme: 'auto',
    rejectTags: ['搞笑', '营销'],
    blockedCreators: [],
    videoTags: {
      'BV1xx411c7mD': { tags: ['编程', '教程'], updatedAt: 1 },
      'BV1zz411c7dZ': { tags: ['营销'], updatedAt: 2 }
    }
  },
  bcrf_videos: {
    BV1xx411c7mD: { bvid: 'BV1xx411c7mD', title: 'Python异步', nativeTags: ['搞笑', '娱乐'], lastSeen: 3 },
    BV1yy411c7dE: { bvid: 'BV1yy411c7dE', title: 'Transformer', nativeTags: ['AI', '科普'], lastSeen: 2 },
    BV1zz411c7dZ: { bvid: 'BV1zz411c7dZ', title: '本地标签命中', lastSeen: 1 }
  }
};

globalThis.chrome = {
  storage: {
    local: {
      get: async (key) => {
        if (Array.isArray(key)) {
          const o = {};
          for (const k of key) o[k] = storage[k];
          return o;
        }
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
  action: {
    setBadgeText: async () => {},
    setBadgeBackgroundColor: async () => {}
  },
  tabs: { create: async () => {} }
};
globalThis.indexedDB = { open: () => ({ onupgradeneeded: null, onsuccess: null, onerror: null }) };

vm.runInThisContext(code);

// 关闭网络拉取，专注测试过滤逻辑
globalThis.__bcrf_api.handleGetVideoNativeTags = async () => ({ ok: true, tags: [] });

const res = await globalThis.__bcrf_api.handleGetLearningVideos({ query: '', tag: '全部' });
const shown = (res.videos || []).map((v) => v.bvid).sort();
const expected = ['BV1yy411c7dE'];
const pass1 = JSON.stringify(shown) === JSON.stringify(expected) && res.hiddenCount === 2;

// 场景2：给 BV1yy411c7dE 保存原生标签"搞笑"（模拟视频页/首页提取），应被隐藏
await globalThis.__bcrf_api.handleSaveVideoNativeTags({ bvid: 'BV1yy411c7dE', tags: ['搞笑', '科普'] });
const res2 = await globalThis.__bcrf_api.handleGetLearningVideos({ query: '', tag: '全部' });
const shown2 = (res2.videos || []).map((v) => v.bvid);
const pass2 = shown2.length === 0 && res2.hiddenCount === 3;

console.log(JSON.stringify({
  scenario1: { shown, hiddenCount: res.hiddenCount, pass: pass1 },
  scenario2: { shown: shown2, hiddenCount: res2.hiddenCount, pass: pass2 }
}, null, 2));
const pass = pass1 && pass2;
process.exit(pass ? 0 : 1);

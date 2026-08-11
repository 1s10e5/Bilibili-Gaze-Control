/**
 * ai-core.js — AI Analyzer v0.1 核心（纯逻辑 + 网络，不依赖 chrome API）
 *
 * 设计原则（V0.35）：
 *   AI 负责"判断"，插件程序负责"执行"。
 *   本模块只做：B 站数据采集（WBI 签名 + Cookie）→ 评论归一化/预过滤 →
 *   Prompt 构建 → DeepSeek 调用（JSON 模式）→ 结果校验 → 返回结构化 AnalysisResult。
 *   写入 IndexedDB / 生成 TagRecord 由调用方（background.js 或测试脚本）完成。
 *
 * 兼容：
 *   - Service Worker：background.js 用 importScripts 加载，挂到 globalThis.AICore
 *   - Node 测试：CommonJS require（scripts/test_ai_analyzer.mjs 用 createRequire）
 */
(function (global) {
  'use strict';

  const DEFAULT_MODEL = 'deepseek-v4-flash';
  const DEEPSEEK_BASE = 'https://api.deepseek.com';
  const PROMPT_VERSION = 'comment_analyzer_v1';
  const CHUNK_SIZE = 120; // 单次请求最多分析的评论数（超出自动分批）
  const DEFAULT_MAX_COMMENTS = 100;

  // 允许 AI 使用的标签目录（与 background.js DEFAULT_TAGS 一致，含层次与权重）
  const AI_TAG_CATALOG = [
    { tag_id: 'correct',       name: '正确的',     level: 'content' },
    { tag_id: 'wrong',         name: '错误的',     level: 'content' },
    { tag_id: 'skilled',       name: '水平高的',   level: 'content' },
    { tag_id: 'lowskill',      name: '水平低的',   level: 'content' },
    { tag_id: 'fake',          name: '虚假的',     level: 'content' },
    { tag_id: 'informative',   name: '信息丰富的', level: 'content' },
    { tag_id: 'thin',          name: '信息不足的', level: 'content' },
    { tag_id: 'clear',         name: '解释清晰的', level: 'content' },
    { tag_id: 'confusing',     name: '解释混乱的', level: 'content' },
    { tag_id: 'flamewar',      name: '引战的',     level: 'behavior' },
    { tag_id: 'counterfeit',   name: '反串的',     level: 'behavior' },
    { tag_id: 'attack',        name: '攻击的',     level: 'behavior' },
    { tag_id: 'spam',          name: '刷屏的',     level: 'behavior' },
    { tag_id: 'meaningless',   name: '无意义的',   level: 'behavior' },
    { tag_id: 'funny',         name: '有趣的',     level: 'value' },
    { tag_id: 'joyful',        name: '欢乐的',     level: 'value' },
    { tag_id: 'hilarious',     name: '搞笑的',     level: 'value' },
    { tag_id: 'inspiring',     name: '有启发的',   level: 'value' },
    { tag_id: 'supplementary', name: '补充知识',   level: 'value' },
    { tag_id: 'question',      name: '提出问题',   level: 'value' },
    { tag_id: 'resource',      name: '提供资料',   level: 'value' },
    { tag_id: 'prestigious',   name: '有威望的',   level: 'value' },
    { tag_id: 'liked',         name: '喜欢的',     level: 'general' },
    { tag_id: 'confused',      name: '疑惑',       level: 'general' },
    { tag_id: 'controversial', name: '争议',       level: 'general' },
    { tag_id: 'weird',         name: '奇怪的',     level: 'general' }
  ];

  // 2026 版 B 站 Web 评论组件内置的 WBI 密钥（nav 接口未登录时不可用，作为兜底）
  const FALLBACK_WBI_KEYS = {
    imgKey: '839c8b697b0d44dc80e9a604592bb432',
    subKey: '02cd020b04d64aacad6b3a08d06f8eb0'
  };

  const MIXIN_KEY_ENC_TAB = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
    33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
    61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
    36, 20, 34, 44, 52
  ];

  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
  const API_TIMEOUT = 12000;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // B 站频道（分区）映射：route → {tid, name}（来自 /c/<route>/ 页面 channelConfigMap，2026-08 抓取）
  const CHANNEL_MAP = {
    ai: { tid: 1011, name: '人工智能' },
    animal: { tid: 1024, name: '动物' },
    car: { tid: 1013, name: '汽车' },
    cinephile: { tid: 1001, name: '影视' },
    dance: { tid: 1004, name: '舞蹈' },
    douga: { tid: 1005, name: '动画' },
    emotion: { tid: 1027, name: '情感' },
    ent: { tid: 1002, name: '娱乐' },
    fashion: { tid: 1014, name: '时尚美妆' },
    food: { tid: 1020, name: '美食' },
    game: { tid: 1008, name: '游戏' },
    gym: { tid: 1017, name: '健身' },
    handmake: { tid: 1019, name: '手工' },
    health: { tid: 1026, name: '健康' },
    home: { tid: 1015, name: '家装房产' },
    information: { tid: 1009, name: '资讯' },
    kichiku: { tid: 1007, name: '鬼畜' },
    knowledge: { tid: 1010, name: '知识' },
    life_experience: { tid: 1031, name: '生活经验' },
    life_joy: { tid: 1030, name: '生活兴趣' },
    music: { tid: 1003, name: '音乐' },
    mysticism: { tid: 1028, name: '神秘学' },
    outdoors: { tid: 1016, name: '户外潮流' },
    painting: { tid: 1006, name: '绘画' },
    parenting: { tid: 1025, name: '亲子' },
    rural: { tid: 1023, name: '三农' },
    shortplay: { tid: 1021, name: '小剧场' },
    sports: { tid: 1018, name: '体育运动' },
    tech: { tid: 1012, name: '科技数码' },
    travel: { tid: 1022, name: '旅游出行' },
    vlog: { tid: 1029, name: '中外生活vlog' }
  };

  // 解析用户输入 → {route, tid, name}。支持：完整网址 / slug / 中文分区名
  function resolveChannel(input) {
    const raw = String(input || '').trim();
    if (!raw) return null;
    const urlM = raw.match(/\/c\/([a-zA-Z0-9_]+)/);
    const slug = urlM ? urlM[1].toLowerCase() : (/^[a-zA-Z0-9_]+$/.test(raw) ? raw.toLowerCase() : '');
    if (slug && CHANNEL_MAP[slug]) {
      return { route: slug, tid: CHANNEL_MAP[slug].tid, name: CHANNEL_MAP[slug].name };
    }
    for (const [route, info] of Object.entries(CHANNEL_MAP)) {
      if (info.name && raw.includes(info.name)) {
        return { route, tid: info.tid, name: info.name };
      }
    }
    return null;
  }

  /* ---------- 工具 ---------- */

  function md5hex(s) {
    // 轻量 md5（Node 与 Chrome SW 都可用；Chrome 运行时用下面自带的实现）
    if (global.crypto && global.crypto.subtle) {
      // SubtleCrypto 是异步的，这里不用；直接走纯 JS 实现以保证同步。
    }
    return pureMd5(s);
  }

  // 纯 JS MD5（blueimp 风格，避免依赖环境差异），仅用于 WBI 签名
  function pureMd5(str) {
    function RotateLeft(lValue, iShiftBits) {
      return (lValue << iShiftBits) | (lValue >>> (32 - iShiftBits));
    }
    function AddUnsigned(lX, lY) {
      const lX8 = lX & 0x80000000;
      const lY8 = lY & 0x80000000;
      const lX4 = lX & 0x40000000;
      const lY4 = lY & 0x40000000;
      const lResult = (lX & 0x3fffffff) + (lY & 0x3fffffff);
      if (lX4 & lY4) return lResult ^ 0x80000000 ^ lX8 ^ lY8;
      if (lX4 | lY4) {
        if (lResult & 0x40000000) return lResult ^ 0xc0000000 ^ lX8 ^ lY8;
        return lResult ^ 0x40000000 ^ lX8 ^ lY8;
      }
      return lResult ^ lX8 ^ lY8;
    }
    function F(x, y, z) { return (x & y) | (~x & z); }
    function G(x, y, z) { return (x & z) | (y & ~z); }
    function H(x, y, z) { return x ^ y ^ z; }
    function I(x, y, z) { return y ^ (x | ~z); }
    function FF(a, b, c, d, x, s, ac) {
      a = AddUnsigned(a, AddUnsigned(AddUnsigned(F(b, c, d), x), ac));
      return AddUnsigned(RotateLeft(a, s), b);
    }
    function GG(a, b, c, d, x, s, ac) {
      a = AddUnsigned(a, AddUnsigned(AddUnsigned(G(b, c, d), x), ac));
      return AddUnsigned(RotateLeft(a, s), b);
    }
    function HH(a, b, c, d, x, s, ac) {
      a = AddUnsigned(a, AddUnsigned(AddUnsigned(H(b, c, d), x), ac));
      return AddUnsigned(RotateLeft(a, s), b);
    }
    function II(a, b, c, d, x, s, ac) {
      a = AddUnsigned(a, AddUnsigned(AddUnsigned(I(b, c, d), x), ac));
      return AddUnsigned(RotateLeft(a, s), b);
    }
    // 字符串 → UTF-8 字节
    const bytes = [];
    for (let i = 0; i < str.length; i++) {
      let c = str.charCodeAt(i);
      if (c > 127) {
        if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
          const c2 = str.charCodeAt(i + 1);
          if (c2 >= 0xdc00 && c2 <= 0xdfff) {
            c = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
            i++;
          }
        }
        if (c <= 0x7ff) {
          bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
        } else if (c <= 0xffff) {
          bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
        } else {
          bytes.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
        }
      } else {
        bytes.push(c);
      }
    }
    const bitLen = bytes.length * 8; // 填充前的真实位长
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    // 64 位长度字段（注意：JS 移位超过 32 位会回绕，需按字节除法取位）
    for (let i = 0; i < 8; i++) bytes.push(Math.floor(bitLen / Math.pow(2, 8 * i)) & 0xff);

    const words = [];
    for (let i = 0; i < bytes.length / 4; i++) {
      words[i] = (bytes[i * 4]) | (bytes[i * 4 + 1] << 8) | (bytes[i * 4 + 2] << 16) | (bytes[i * 4 + 3] << 24);
    }
    const S11 = 7, S12 = 12, S13 = 17, S14 = 22;
    const S21 = 5, S22 = 9, S23 = 14, S24 = 20;
    const S31 = 4, S32 = 11, S33 = 16, S34 = 23;
    const S41 = 6, S42 = 10, S43 = 15, S44 = 21;
    let a = 1732584193, b = -271733879, c = -1732584194, d = 271733878;
    for (let k = 0; k < words.length; k += 16) {
      const x = words.slice(k, k + 16);
      const A = a, B = b, C = c, D = d;
      a = FF(a, b, c, d, x[0], S11, -680876936);
      d = FF(d, a, b, c, x[1], S12, -389564586);
      c = FF(c, d, a, b, x[2], S13, 606105819);
      b = FF(b, c, d, a, x[3], S14, -1044525330);
      a = FF(a, b, c, d, x[4], S11, -176418897);
      d = FF(d, a, b, c, x[5], S12, 1200080426);
      c = FF(c, d, a, b, x[6], S13, -1473231341);
      b = FF(b, c, d, a, x[7], S14, -45705983);
      a = FF(a, b, c, d, x[8], S11, 1770035416);
      d = FF(d, a, b, c, x[9], S12, -1958414417);
      c = FF(c, d, a, b, x[10], S13, -42063);
      b = FF(b, c, d, a, x[11], S14, -1990404162);
      a = FF(a, b, c, d, x[12], S11, 1804603682);
      d = FF(d, a, b, c, x[13], S12, -40341101);
      c = FF(c, d, a, b, x[14], S13, -1502002290);
      b = FF(b, c, d, a, x[15], S14, 1236535329);
      a = GG(a, b, c, d, x[1], S21, -165796510);
      d = GG(d, a, b, c, x[6], S22, -1069501632);
      c = GG(c, d, a, b, x[11], S23, 643717713);
      b = GG(b, c, d, a, x[0], S24, -373897302);
      a = GG(a, b, c, d, x[5], S21, -701558691);
      d = GG(d, a, b, c, x[10], S22, 38016083);
      c = GG(c, d, a, b, x[15], S23, -660478335);
      b = GG(b, c, d, a, x[4], S24, -405537848);
      a = GG(a, b, c, d, x[9], S21, 568446438);
      d = GG(d, a, b, c, x[14], S22, -1019803690);
      c = GG(c, d, a, b, x[3], S23, -187363961);
      b = GG(b, c, d, a, x[8], S24, 1163531501);
      a = GG(a, b, c, d, x[13], S21, -1444681467);
      d = GG(d, a, b, c, x[2], S22, -51403784);
      c = GG(c, d, a, b, x[7], S23, 1735328473);
      b = GG(b, c, d, a, x[12], S24, -1926607734);
      a = HH(a, b, c, d, x[5], S31, -378558);
      d = HH(d, a, b, c, x[8], S32, -2022574463);
      c = HH(c, d, a, b, x[11], S33, 1839030562);
      b = HH(b, c, d, a, x[14], S34, -35309556);
      a = HH(a, b, c, d, x[1], S31, -1530992060);
      d = HH(d, a, b, c, x[4], S32, 1272893353);
      c = HH(c, d, a, b, x[7], S33, -155497632);
      b = HH(b, c, d, a, x[10], S34, -1094730640);
      a = HH(a, b, c, d, x[13], S31, 681279174);
      d = HH(d, a, b, c, x[0], S32, -358537222);
      c = HH(c, d, a, b, x[3], S33, -722521979);
      b = HH(b, c, d, a, x[6], S34, 76029189);
      a = HH(a, b, c, d, x[9], S31, -640364487);
      d = HH(d, a, b, c, x[12], S32, -421815835);
      c = HH(c, d, a, b, x[15], S33, 530742520);
      b = HH(b, c, d, a, x[2], S34, -995338651);
      a = II(a, b, c, d, x[0], S41, -198630844);
      d = II(d, a, b, c, x[7], S42, 1126891415);
      c = II(c, d, a, b, x[14], S43, -1416354905);
      b = II(b, c, d, a, x[5], S44, -57434055);
      a = II(a, b, c, d, x[12], S41, 1700485571);
      d = II(d, a, b, c, x[3], S42, -1894986606);
      c = II(c, d, a, b, x[10], S43, -1051523);
      b = II(b, c, d, a, x[1], S44, -2054922799);
      a = II(a, b, c, d, x[8], S41, 1873313359);
      d = II(d, a, b, c, x[15], S42, -30611744);
      c = II(c, d, a, b, x[6], S43, -1560198380);
      b = II(b, c, d, a, x[13], S44, 1309151649);
      a = II(a, b, c, d, x[4], S41, -145523070);
      d = II(d, a, b, c, x[11], S42, -1120210379);
      c = II(c, d, a, b, x[2], S43, 718787259);
      b = II(b, c, d, a, x[9], S44, -343485551);
      a = AddUnsigned(a, A);
      b = AddUnsigned(b, B);
      c = AddUnsigned(c, C);
      d = AddUnsigned(d, D);
    }
    // MD5 摘要按 32 位字的字节序（小端）输出
    const toHexWord = (n) => {
      let s = '';
      for (let i = 0; i < 4; i++) {
        s += ((n >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
      }
      return s;
    };
    return toHexWord(a) + toHexWord(b) + toHexWord(c) + toHexWord(d);
  }

  function getMixinKey(orig) {
    return MIXIN_KEY_ENC_TAB.map((n) => orig[n]).join('').slice(0, 32);
  }

  // B 站 WBI 签名：params 加 wts 后按键名排序拼接，再 md5(拼接 + mixinKey)
  function encWbi(params, imgKey, subKey) {
    const mixinKey = getMixinKey(imgKey + subKey);
    const wts = Math.round(Date.now() / 1000);
    const p = Object.assign({}, params, { wts });
    const sorted = Object.keys(p)
      .sort()
      .map((k) => `${k}=${encodeURIComponent(String(p[k]))}`)
      .join('&');
    return Object.assign({}, p, { w_rid: md5hex(sorted + mixinKey) });
  }

  function clamp01(n) {
    const v = Number(n);
    if (!isFinite(v)) return 0;
    return Math.max(0, Math.min(1, v));
  }

  function fmtTime(ts) {
    const d = new Date(Number(ts) * 1000);
    if (isNaN(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  // 显式 emoji 码段（避免 \p{Extended_Pictographic} 误伤汉字）
  const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}\u{20E3}\u{1F1E6}-\u{1F1FF}\u{2190}-\u{21FF}\u{2B50}\u{2B55}\u{3030}\u{303D}\u{3297}\u{3299}]/gu;
  const PUNCT_RE = /[\s~～!！?？。，,、.…·*＊]+/g;

  // 短文本是否是"纯表情/纯标点"（长文本一律不算垃圾）
  function isJunkShort(text) {
    if (String(text || '').length > 12) return false;
    const rest = String(text || '')
      .replace(EMOJI_RE, '')
      .replace(PUNCT_RE, '');
    return rest.length === 0;
  }

  /* ---------- B 站客户端 ---------- */

  /**
   * 创建 B 站 API 客户端。
   * options:
   *   fetchFn   fetch 实现（默认 global.fetch）
   *   cookieJar Map 实例（Node 测试用；SW 里不需要，浏览器自动带 Cookie）
   *   wbiKeys   {imgKey, subKey}（默认尝试 nav，失败用内置兜底密钥）
   */
  function createBiliClient(options) {
    const opts = options || {};
    const fetchFn = opts.fetchFn || global.fetch;
    const jar = opts.cookieJar || null;
    let wbiKeys = opts.wbiKeys || null;
    let warmed = false;

    function storeCookies(res) {
      if (!jar) return;
      const raw = (typeof res.headers.getSetCookie === 'function')
        ? res.headers.getSetCookie()
        : [];
      for (const line of raw) {
        const pair = line.split(';')[0];
        const i = pair.indexOf('=');
        if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
      }
    }

    function cookieHeader() {
      if (!jar) return '';
      return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    }

    async function warmCookies() {
      if (warmed || !jar) return;
      try {
        const res = await fetchFn('https://www.bilibili.com/', {
          headers: { 'User-Agent': UA, 'Accept': 'text/html' }
        });
        storeCookies(res);
        await res.text();
      } catch (e) { /* 预热失败不阻断 */ }
      warmed = true;
    }

    async function jsonGet(url, referer) {
      const headers = {
        'User-Agent': UA,
        'Accept': 'application/json, text/plain, */*'
      };
      const ck = cookieHeader();
      if (ck) headers.Cookie = ck;
      if (referer) headers.Referer = referer;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), API_TIMEOUT);
      try {
        const res = await fetchFn(url, { headers, signal: ctrl.signal });
        storeCookies(res);
        const ct = res.headers.get('content-type') || '';
        if (!ct.includes('json')) {
          const e = new Error('非 JSON 响应（可能触发风控）：HTTP ' + res.status);
          e.isHtml = true;
          throw e;
        }
        return res.json();
      } finally {
        clearTimeout(timer);
      }
    }

    async function getWbiKeys() {
      if (wbiKeys) return wbiKeys;
      try {
        const nav = await jsonGet('https://api.bilibili.com/x/web-interface/nav',
          'https://www.bilibili.com/');
        if (nav && nav.code === 0 && nav.data && nav.data.wbi_img) {
          const imgUrl = nav.data.wbi_img.img_url || '';
          const subUrl = nav.data.wbi_img.sub_url || '';
          const file = (u) => (u.split('/').pop() || '').split('.')[0];
          if (imgUrl && subUrl) {
            wbiKeys = { imgKey: file(imgUrl), subKey: file(subUrl) };
            return wbiKeys;
          }
        }
      } catch (e) { /* 未登录或网络异常，使用兜底密钥 */ }
      wbiKeys = Object.assign({}, FALLBACK_WBI_KEYS);
      return wbiKeys;
    }

    async function wbiGet(path, params, referer) {
      await getWbiKeys();
      const signed = encWbi(params, wbiKeys.imgKey, wbiKeys.subKey);
      const qs = Object.keys(signed)
        .map((k) => `${k}=${encodeURIComponent(String(signed[k]))}`)
        .join('&');
      return jsonGet(`https://api.bilibili.com${path}?${qs}`, referer);
    }

    // 视频信息（含分 P 列表）
    async function getVideoInfo(bvid) {
      await warmCookies();
      const d = await jsonGet(
        `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
        `https://www.bilibili.com/video/${bvid}`
      );
      if (!d || d.code !== 0 || !d.data) {
        throw new Error('获取视频信息失败：' + String((d && d.message) || (d && d.code) || '未知错误'));
      }
      const v = d.data;
      return {
        aid: String(v.aid),
        bvid: String(v.bvid || bvid),
        title: String(v.title || ''),
        desc: String(v.desc || ''),
        tname: String(v.tname || ''),
        owner: {
          mid: String((v.owner && v.owner.mid) || ''),
          name: String((v.owner && v.owner.name) || '')
        },
        pages: Array.isArray(v.pages) ? v.pages.map((p) => ({
          cid: String(p.cid),
          page: Number(p.page) || 1,
          part: String(p.part || ''),
          duration: Number(p.duration) || 0
        })) : [],
        stat: (v.stat && typeof v.stat === 'object') ? v.stat : {},
        pubdate: Number(v.pubdate) || 0,
        ctime: Number(v.ctime) || 0
      };
    }

    // 视频标签（x/tag/archive/tags；失败降级：页面 meta keywords）
    async function getVideoTags(bvid) {
      await warmCookies();
      try {
        const d = await jsonGet(
          `https://api.bilibili.com/x/tag/archive/tags?bvid=${encodeURIComponent(bvid)}`,
          `https://www.bilibili.com/video/${bvid}`
        );
        if (d && d.code === 0 && Array.isArray(d.data)) {
          return d.data.map((t) => String(t.tag_name || '')).filter(Boolean).slice(0, 20);
        }
      } catch (e) { /* 继续降级 */ }
      // 兜底：视频页 <meta keywords>
      try {
        const res = await fetchFn(`https://www.bilibili.com/video/${encodeURIComponent(bvid)}`, {
          headers: { 'User-Agent': UA, 'Referer': 'https://www.bilibili.com/' }
        });
        const html = await res.text();
        const m = html.match(/<meta name="keywords" content="([^"]+)"/i);
        if (m && m[1]) {
          return m[1].split(',').map((s) => s.trim()).filter(Boolean).slice(0, 20);
        }
      } catch (e) { /* 忽略 */ }
      return [];
    }

    // AI 字幕（x/player/wbi/v2 → subtitle.subtitles[].subtitle_url → JSON body）
    // V0.35 内容定义数据源之一：B 站 AI 字幕（ai-zh / ai-en 优先）
    async function getAiSubtitle(bvid, cid) {
      await warmCookies();
      try {
        const d = await wbiGet('/x/player/wbi/v2', { bvid, cid }, `https://www.bilibili.com/video/${bvid}`);
        const subtitles = d && d.code === 0 && d.data && d.data.subtitle
          ? d.data.subtitle.subtitles || []
          : [];
        const tracks = subtitles.filter((s) => s && s.subtitle_url);
        if (!tracks.length) return { ok: false, error: '该视频无 AI 字幕' };
        const track = tracks.find((s) => /^ai/i.test(String(s.lan || ''))) || tracks[0];
        let url = String(track.subtitle_url || '');
        if (url.startsWith('//')) url = 'https:' + url;
        const headers = { 'User-Agent': UA, 'Referer': `https://www.bilibili.com/video/${bvid}/` };
        const ck = cookieHeader();
        if (ck) headers.Cookie = ck;
        const res = await fetchFn(url, { headers });
        const j = await res.json();
        const lines = (Array.isArray(j && j.body) ? j.body : [])
          .map((b) => String(b && b.content || '').trim())
          .filter(Boolean);
        return {
          ok: lines.length > 0,
          lan: String(track.lan || ''),
          lines,
          error: lines.length ? '' : '字幕内容为空'
        };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    // 首页推荐流（Auto Browse v0.3 视频来源）：x/web-interface/wbi/index/top/feed/rcmd
    // items 不含分区名，后续按需用 getVideoInfo 补全（tname/owner/desc）
    async function getRecommendations(options) {
      await warmCookies();
      const o = options || {};
      const freshIdx = Math.max(1, Number(o.freshIdx) || 1);
      const ps = Math.max(1, Math.min(40, Number(o.ps) || 20));
      const params = {
        web_location: 1430650,
        y_num: ps,
        fresh_type: 4,
        feed_version: 'V8',
        fresh_idx_1h: freshIdx,
        fetch_row: 4 + (freshIdx - 1) * 3,
        fresh_idx: freshIdx,
        brush: freshIdx,
        device: 'win',
        homepage_ver: 1,
        ps
      };
      const d = await wbiGet('/x/web-interface/wbi/index/top/feed/rcmd', params,
        'https://www.bilibili.com/');
      if (!d || d.code !== 0 || !Array.isArray(d.data && d.data.item)) {
        throw new Error('获取推荐流失败：' + String((d && d.message) || (d && d.code) || '未知错误'));
      }
      return d.data.item
        .filter((it) => it && it.bvid && String(it.bvid).startsWith('BV'))
        .map((it) => ({
          bvid: String(it.bvid),
          title: String((it.title || '').replace(/<[^>]+>/g, '').trim()),
          duration: Number(it.duration) || 0,
          owner: {
            mid: String((it.owner && it.owner.mid) || ''),
            name: String((it.owner && it.owner.name) || '')
          },
          rcmdReason: String((it.rcmd_reason && (it.rcmd_reason.content || it.rcmd_reason.content_type)) || '')
        }));
    }

    // 分区频道视频（Auto Browse v0.3 分区来源）：x/web-interface/region/feed/rcmd
    // 从分区页 https://www.bilibili.com/c/<route>/ 直接取该分区视频，天然满足"限制分区"
    async function getChannelVideos(options) {
      await warmCookies();
      const o = options || {};
      const tid = Number(o.tid);
      if (!tid) throw new Error('缺少分区 tid');
      const page = Math.max(1, Number(o.page) || 1);
      const params = {
        display_id: Number(o.displayId) || 2,
        request_cnt: Math.max(1, Math.min(30, Number(o.requestCnt) || 15)),
        from_region: tid,
        device: 'web',
        plat: 30,
        web_location: 333.40138,
        page
      };
      const d = await wbiGet('/x/web-interface/region/feed/rcmd', params,
        `https://www.bilibili.com/c/${o.route || ''}/`);
      if (!d || d.code !== 0 || !Array.isArray(d.data && d.data.archives)) {
        throw new Error('获取分区视频失败：' + String((d && d.message) || (d && d.code) || '未知错误'));
      }
      return d.data.archives
        .filter((it) => it && it.bvid && String(it.bvid).startsWith('BV'))
        .map((it) => ({
          bvid: String(it.bvid),
          title: String((it.title || '').replace(/<[^>]+>/g, '').trim()),
          duration: Number(it.duration) || 0,
          owner: {
            mid: String((it.owner && it.owner.mid) || ''),
            name: String((it.owner && it.owner.name) || '')
          },
          rcmdReason: String((it.rcmd_reason && (it.rcmd_reason.content || '')) || '')
        }));
    }

    // 根评论：x/v2/reply/wbi/main，mode=3 按时间（本环境每次只回一页，多次拉取去重以覆盖更多）
    async function fetchRootComments(aid, maxCalls) {
      await warmCookies();
      const roots = new Map();
      const top = new Map();
      const calls = Math.max(1, Number(maxCalls) || 6);
      for (let i = 0; i < calls; i++) {
        try {
          const d = await wbiGet('/x/v2/reply/wbi/main', {
            type: 1,
            oid: aid,
            mode: 3,
            pagination_str: JSON.stringify({ offset: '' }),
            plat: 1,
            web_location: 1315875
          }, `https://www.bilibili.com/video/${aid ? 'av' + aid : ''}`);
          if (d && d.code === 0 && d.data) {
            for (const r of d.data.replies || []) {
              const id = String(r.rpid_str || r.rpid);
              if (id && !roots.has(id)) roots.set(id, r);
            }
            for (const r of d.data.top_replies || []) {
              const id = String(r.rpid_str || r.rpid);
              if (id && !top.has(id)) top.set(id, r);
            }
            if (d.data.cursor && d.data.cursor.pagination_reply && d.data.cursor.pagination_reply.next_offset) {
              // 真实环境存在分页游标：继续翻页直到 is_end
              let offset = d.data.cursor.pagination_reply.next_offset;
              let guard = 0;
              while (offset && guard < 10) {
                guard++;
                const d2 = await wbiGet('/x/v2/reply/wbi/main', {
                  type: 1,
                  oid: aid,
                  mode: 3,
                  pagination_str: JSON.stringify({ offset: String(offset) }),
                  plat: 1,
                  web_location: 1315875
                }, `https://www.bilibili.com/video/av${aid}`);
                if (!d2 || d2.code !== 0 || !d2.data) break;
                for (const r of d2.data.replies || []) {
                  const id = String(r.rpid_str || r.rpid);
                  if (id && !roots.has(id)) roots.set(id, r);
                }
                const next = d2.data.cursor && d2.data.cursor.pagination_reply
                  && d2.data.cursor.pagination_reply.next_offset;
                offset = next || '';
                if (d2.data.cursor && d2.data.cursor.is_end) break;
              }
              break; // 已翻页到结尾
            }
          }
        } catch (e) { /* 单次失败继续尝试 */ }
        if (i < calls - 1) await sleep(350);
      }
      return { roots: [...roots.values()], top: [...top.values()] };
    }

    // 楼中楼：x/v2/reply/reply 分页拉取
    async function fetchSubReplies(aid, rootId) {
      const out = [];
      let pn = 1;
      const ps = 20;
      for (let i = 0; i < 20; i++) {
        let d;
        try {
          d = await jsonGet(
            `https://api.bilibili.com/x/v2/reply/reply?type=1&oid=${encodeURIComponent(aid)}&root=${encodeURIComponent(rootId)}&ps=${ps}&pn=${pn}`,
            `https://www.bilibili.com/video/av${aid}`
          );
        } catch (e) {
          // 某些环境需要 WBI：重试签名版
          try {
            d = await wbiGet('/x/v2/reply/reply', { type: 1, oid: aid, root: rootId, ps, pn },
              `https://www.bilibili.com/video/av${aid}`);
          } catch (e2) {
            break;
          }
        }
        if (!d || d.code !== 0 || !d.data) break;
        const replies = d.data.replies || [];
        out.push(...replies);
        const count = Number((d.data.page && d.data.page.count) || 0);
        if (replies.length < ps || out.length >= count) break;
        pn++;
      }
      return out;
    }

    // 拉取完整评论（置顶 + 根评论 + 楼中楼）
    async function fetchComments(aid, options) {
      const opt = options || {};
      const { roots, top } = await fetchRootComments(aid, opt.maxRootCalls);
      const all = [];
      for (const r of top) all.push(normalizeReply(r, true));
      for (const r of roots) {
        all.push(normalizeReply(r, false));
        const rc = Number(r.count) || 0;
        if (rc > 0 && opt.includeSub !== false) {
          const subs = await fetchSubReplies(aid, String(r.rpid_str || r.rpid));
          for (const s of subs) all.push(normalizeReply(s, false));
        }
      }
      return all;
    }

    return {
      getVideoInfo,
      getVideoTags,
      getAiSubtitle,
      getRecommendations,
      getChannelVideos,
      fetchComments,
      fetchRootComments,
      fetchSubReplies,
      warmCookies
    };
  }

  // B 站回复对象 → 统一评论结构
  function normalizeReply(r, isPinned) {
    const content = (r && r.content && r.content.message) || '';
    return {
      rpid: String(r.rpid_str || r.rpid || ''),
      mid: String(r.mid_str || r.mid || ''),
      uname: String((r.member && r.member.uname) || ''),
      avatar: String((r.member && r.member.avatar) || ''),
      content: String(content),
      ctime: Number(r.ctime) || 0,
      like: Number(r.like) || 0,
      rcount: Number(r.rcount) || 0,
      parent: String(r.parent_str || r.parent || '0'),
      root: String(r.root_str || r.root || '0'),
      isPinned: !!isPinned,
      invisible: !!(r.invisible)
    };
  }

  /* ---------- 评论预过滤（V0.35 §17：去重 / 过短 / 纯表情 / 重复内容 / 明显无信息） ---------- */

  function prefilterComments(comments, max) {
    const seenRpid = new Set();
    const seenContent = new Set();
    const out = [];
    for (const c of comments || []) {
      if (!c || c.invisible) continue;
      if (!c.rpid || seenRpid.has(c.rpid)) continue;
      seenRpid.add(c.rpid);
      const text = String(c.content || '').trim();
      if (text.length < 2) continue;
      if (isJunkShort(text)) continue;
      const norm = text.replace(/\s+/g, '');
      if (norm.length < 2) continue;
      if (seenContent.has(norm)) continue; // 重复内容只保留一条
      seenContent.add(norm);
      out.push(c);
    }
    // 时间顺序（新→旧），取最新 N 条
    out.sort((a, b) => (Number(b.ctime) || 0) - (Number(a.ctime) || 0));
    const n = Math.max(1, Number(max) || DEFAULT_MAX_COMMENTS);
    return out.slice(0, n);
  }

  /* ---------- Prompt ---------- */

  function systemPrompt() {
    return [
      '你是 Bilibili 内容分析器（本地评论信誉增强插件 · AI Analyzer v0.1）。',
      '',
      '职责：',
      '1. 基于视频信息（标题/简介/分区/标签/分P名称/时长）分析第 1 个分P 的视频内容，判断主题类别，并评估它是否符合给定的空间；',
      '2. 分析评论列表（已按时间新→旧排序），识别有标记价值的评论；',
      '3. 对值得标记的评论，从标签清单中选择最贴切的 1~3 个标签，并给出 0~1 的置信度；',
      '4. 只输出一个 JSON 对象，禁止输出任何额外文字或 Markdown 代码块。',
      '',
      '约束：',
      '1. 只能使用标签清单中的标签名；',
      '2. 只评价评论内容本身，不对评论者做人格/身份/动机判断；',
      '3. 每条评论最多 3 个标签；没有标记价值的评论不要出现在输出里；',
      '4. 置信度低于 0.6 的标签不要输出；不确定时宁可不标记；',
      '5. 标签含义：内容质量（正确/错误/水平/信息量/清晰度）、行为质量（引战/攻击/刷屏/无意义）、信息价值（有趣/启发/补充/提问/资料）、通用偏好（喜欢/疑惑/争议/奇怪）；',
      '6. rpid 必须原样返回，不能修改或编造。'
    ].join('\n');
  }

  function tagCatalogText() {
    const lines = [];
    const groups = {};
    for (const t of AI_TAG_CATALOG) {
      (groups[t.level] = groups[t.level] || []).push(t.name);
    }
    const levelNames = { content: '内容质量', behavior: '行为质量', value: '信息价值', general: '通用偏好' };
    for (const [lv, names] of Object.entries(groups)) {
      lines.push(`- ${levelNames[lv] || lv}：${names.join('、')}`);
    }
    return lines.join('\n');
  }

  // 严格度预设（1=宽松 … 5=严格）：生成给 AI 的默认评价规则
  function strictnessRules(level) {
    const n = Math.max(1, Math.min(5, Number(level) || 3));
    const map = {
      1: [
        '鼓励标记：评论只要有一点信息量或情绪价值就值得标记',
        '允许使用较宽泛的标签（如 喜欢的/有趣的/疑惑）',
        '负面标签（引战/攻击/虚假）仅在非常明显时使用'
      ],
      2: [
        '可以标记大多数有明显信息量的评论',
        '标签尺度略宽，但避免给纯灌水、无信息评论打标签'
      ],
      3: [
        '只标记有明确价值的评论（信息/启发/提问/争议等）',
        '每个标签都要求评论内容有对应证据',
        '拿不准时不标记'
      ],
      4: [
        '只标记高价值评论：明确正确/信息丰富/有启发/重要提问/提供资料',
        '忽略普通互动与无信息评论',
        '负面标签（引战/攻击/虚假）只在证据明显时使用'
      ],
      5: [
        '宁缺毋滥：只标记最有价值的少数评论',
        '低置信度的建议不要输出（约 0.8 以上）',
        '明确忽略广告、灌水、纯表情、无信息评论',
        '负面标签要求确凿证据（明显攻击/引战/虚假）'
      ]
    };
    return map[n] || map[3];
  }

  function buildUserPrompt(ctx) {
    const { video, part, tags, space, comments, promptVersion } = ctx;
    const strictness = Math.max(1, Math.min(5, Number(space && space.aiStrictness) || 3));
    const strictLabel = { 1: '宽松', 2: '偏宽松', 3: '适中', 4: '偏严格', 5: '严格' }[strictness] || '适中';
    const videoBlock = {
      bvid: video.bvid,
      title: String(video.title || '').slice(0, 200),
      description: String(video.desc || '').slice(0, 1500),
      partition: String(video.tname || part.part || '未知分区'),
      tags: tags || [],
      ai_subtitle: String(ctx.subtitle || '').slice(0, 6000), // B 站 AI 字幕（第 1 个分P）
      part: {
        index: part.page,
        name: part.part,
        duration_sec: part.duration
      },
      up: video.owner,
      pubdate: fmtTime(video.pubdate),
      stat: {
        view: Number(video.stat && video.stat.view) || 0,
        like: Number(video.stat && video.stat.like) || 0,
        reply: Number(video.stat && video.stat.reply) || 0
      }
    };
    const spaceBlock = space ? {
      id: space.id || 'default',
      name: space.name || '默认空间',
      includedKeywords: space.includedKeywords || [],
      excludedKeywords: space.excludedKeywords || []
    } : { id: 'default', name: '默认空间', includedKeywords: [], excludedKeywords: [] };
    // 空间评价标准：严格度预设 + 用户自定义标准（自定义优先）
    const evalBlock = {
      strictness: strictLabel + '（' + strictness + '/5）',
      custom_criteria: String((space && space.aiCriteria) || ''),
      auto_rules: strictnessRules(strictness)
    };
    const commentBlock = comments.map((c, i) => ({
      i,
      rpid: c.rpid,
      uname: c.uname,
      date: fmtTime(c.ctime),
      like: c.like,
      content: String(c.content || '').slice(0, 300)
    }));
    const schema = {
      prompt_version: promptVersion,
      video_analysis: {
        summary: '一句话概括视频内容',
        category: '内容分类（如：编程教程/学习资料/娱乐/生活等）',
        is_relevant_to_space: true,
        relevance_score: 0.96,
        reason: '简短理由'
      },
      comment_analysis: [
        {
          rpid: '评论编号（原样返回）',
          tags: [{ name: '标签名', confidence: 0.87 }]
        }
      ],
      task_action: {
        action: 'next_video | stop',
        reason: '简短说明'
      }
    };
    return [
      '## 任务',
      '请按以下 JSON 结构输出分析结果：',
      JSON.stringify(schema, null, 2),
      '',
      '## 当前空间',
      JSON.stringify(spaceBlock),
      '',
      '## 评价标准（严格度与自定义标准，自定义优先）',
      JSON.stringify(evalBlock, null, 2),
      '',
      '## 视频信息（仅分析第 1 个分P）',
      JSON.stringify(videoBlock, null, 2),
      '',
      '## 评论列表（已按时间新→旧排序，共 ' + comments.length + ' 条）',
      '只对其中有标记价值的评论输出 rpid 与标签；rpid 必须与下面完全一致。',
      JSON.stringify(commentBlock),
      '',
      '## 可用标签清单',
      tagCatalogText()
    ].join('\n');
  }

  /* ---------- DeepSeek ---------- */

  async function callDeepSeek(options) {
    const o = options || {};
    const apiKey = o.apiKey || '';
    if (!apiKey) throw new Error('未配置 DeepSeek API Key');
    const baseUrl = String(o.baseUrl || DEEPSEEK_BASE).replace(/\/+$/, '');
    const model = o.model || DEFAULT_MODEL;
    const fetchFn = o.fetchFn || global.fetch;
    let maxTokens = Math.max(1000, Number(o.maxTokens) || 20000);
    // 空内容重试一次：推理模型可能因 reasoning 占满 max_tokens 导致 content 为空
    for (let attempt = 0; attempt < 2; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), o.timeoutMs || 180000);
      let data;
      try {
      const resp = await fetchFn(baseUrl + '/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + apiKey
        },
        body: JSON.stringify({
          model,
          messages: o.messages,
          max_tokens: maxTokens,
          temperature: (o.temperature === undefined ? 0.3 : o.temperature),
          stream: false,
          response_format: { type: 'json_object' }
        }),
        signal: o.signal || ctrl.signal
      });
        if (!resp.ok) {
          const t = await resp.text();
          throw new Error('DeepSeek HTTP ' + resp.status + '：' + t.slice(0, 300));
        }
        data = await resp.json();
      } finally {
        clearTimeout(timer);
      }
      const choice = data.choices && data.choices[0];
      const msg = choice && choice.message;
      const content = String((msg && msg.content) || '').trim();
      if (content) {
        return {
          content,
          usage: data.usage || null,
          model: data.model || model,
          finishReason: choice && choice.finish_reason
        };
      }
      if (attempt === 0) {
        maxTokens = Math.min(64000, maxTokens * 2); // 重试时翻倍
        continue;
      }
      throw new Error('DeepSeek 返回空内容（reasoning 占满 max_tokens=' + maxTokens +
        '，可在 AI 页调大"最大 Token 数"，或减小每视频评论数）');
    }
    throw new Error('DeepSeek 调用异常');
  }

  function parseJsonStrict(text) {
    const t = String(text || '').trim();
    try {
      return { value: JSON.parse(t), raw: t };
    } catch (e) { /* 尝试提取第一个 { ... } 块 */ }
    const start = t.indexOf('{');
    if (start >= 0) {
      let depth = 0;
      for (let i = start; i < t.length; i++) {
        if (t[i] === '{') depth++;
        else if (t[i] === '}') {
          depth--;
          if (depth === 0) {
            const sub = t.slice(start, i + 1);
            try {
              return { value: JSON.parse(sub), raw: sub };
            } catch (e2) { break; }
          }
        }
      }
    }
    throw new Error('AI 输出不是合法 JSON');
  }

  /* ---------- 校验 / 归一化 ---------- */

  function validateAnalysis(result, comments, allowedNames) {
    const byRpid = new Map((comments || []).map((c) => [c.rpid, c]));
    const errors = [];
    const r = (result && typeof result === 'object') ? result : {};
    const videoAnalysis = (r.video_analysis && typeof r.video_analysis === 'object') ? r.video_analysis : {};
    const cleanedVideo = {
      summary: String(videoAnalysis.summary || '').slice(0, 300),
      category: String(videoAnalysis.category || '').slice(0, 60),
      is_relevant_to_space: !!videoAnalysis.is_relevant_to_space,
      relevance_score: clamp01(videoAnalysis.relevance_score),
      reason: String(videoAnalysis.reason || '').slice(0, 300)
    };
    const commentAnalysis = [];
    const items = Array.isArray(r.comment_analysis) ? r.comment_analysis : [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const rpid = String(item.rpid || '').trim();
      if (!byRpid.has(rpid)) {
        errors.push('AI 返回未知 rpid: ' + rpid);
        continue;
      }
      const tags = [];
      for (const t of Array.isArray(item.tags) ? item.tags : []) {
        if (!t || typeof t !== 'object') continue;
        const name = String(t.name || '').trim();
        if (!allowedNames.has(name)) {
          errors.push('AI 返回非法标签: ' + name);
          continue;
        }
        const confidence = clamp01(t.confidence);
        tags.push({ name, confidence });
      }
      if (tags.length) {
        commentAnalysis.push({
          rpid,
          tags,
          note: String(item.note || '').slice(0, 100)
        });
      }
    }
    const taskAction = (r.task_action && typeof r.task_action === 'object') ? r.task_action : {};
    const action = String(taskAction.action || 'stop') === 'next_video' ? 'next_video' : 'stop';
    return {
      video_analysis: cleanedVideo,
      comment_analysis: commentAnalysis,
      task_action: {
        action,
        reason: String(taskAction.reason || '').slice(0, 200)
      },
      errors
    };
  }

  /* ---------- 分析管线 ---------- */

  /**
   * 完整分析：视频信息 → 评论采集 → 预过滤 → DeepSeek → 校验。
   * options:
   *   bvid, partIndex(=1), maxComments(=100), space, apiKey, model, baseUrl,
   *   bili(客户端), onProgress(msg)
   * 返回：
   *   { ok, promptVersion, video, part, tags, space, comments(已分析), allCommentCount,
   *     analysis(校验后), usage, chunkCount, errors }
   */
  async function runAnalysis(options) {
    const o = options || {};
    const bvid = String(o.bvid || '').trim();
    if (!bvid) throw new Error('缺少 bvid');
    const partIndex = Math.max(1, Number(o.partIndex) || 1);
    const maxComments = Math.max(1, Number(o.maxComments) || DEFAULT_MAX_COMMENTS);
    const bili = o.bili || createBiliClient({});
    const progress = o.onProgress || (() => {});

    progress('获取视频信息（BV ' + bvid + '，第 ' + partIndex + 'P）…');
    const video = o.video || await bili.getVideoInfo(bvid);
    if (!video.pages.length) throw new Error('视频没有分P信息');
    const part = video.pages[Math.min(partIndex, video.pages.length) - 1];

    progress('获取视频标签…');
    const tags = o.tags || await bili.getVideoTags(bvid);

    progress('获取 B 站 AI 字幕（第 ' + part.page + 'P）…');
    const subtitle = o.subtitle || await bili.getAiSubtitle(bvid, part.cid);
    const subtitleText = subtitle && subtitle.ok
      ? (subtitle.lines || []).slice(0, 400).join('\n')
      : '';

    // 空间解析：优先用调用方提供的对象，否则通过 resolveSpace 回调（分区名+标签）匹配
    let space = o.space || null;
    if (!space && typeof o.resolveSpace === 'function') {
      try {
        space = await o.resolveSpace({ video, tags });
      } catch (e) { /* 空间解析失败不阻断分析 */ }
    }

    // 是否分析评论（Auto Browse v0.3 扫描模式可跳过，只做视频内容判断）
    const analyzeComments = o.analyzeComments !== false;
    let allComments = [];
    let comments = [];
    if (analyzeComments) {
      progress('拉取评论区（置顶 + 根评论 + 楼中楼，多次去重）…');
      allComments = await bili.fetchComments(video.aid, {});
      progress('预过滤评论（去重/过滤无信息，按时间新→旧）…');
      comments = prefilterComments(allComments, maxComments);
    }

    const promptVersion = PROMPT_VERSION;
    // 分批调用（每批 ≤ CHUNK_SIZE）。
    // 注意：即使 0 条评论（只分析视频的扫描模式）也必须执行一次调用，否则不会产出视频分析。
    const chunks = [];
    if (!comments.length) {
      chunks.push([]);
    } else {
      for (let i = 0; i < comments.length; i += CHUNK_SIZE) {
        chunks.push(comments.slice(i, i + CHUNK_SIZE));
      }
    }
    const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    const merged = { comment_analysis: [], errors: [], video_analysis: null, task_action: null };
    const allowedNames = new Set(AI_TAG_CATALOG.map((t) => t.name));
    let chunkCount = 0;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      chunkCount++;
      progress(`调用 DeepSeek（${chunks.length > 1 ? '批次 ' + (i + 1) + '/' + chunks.length + '，' : ''}${chunk.length} 条评论）…`);
      const messages = [
        { role: 'system', content: systemPrompt() },
        {
          role: 'user',
          content: buildUserPrompt({
            video, part, tags, space, comments: chunk, promptVersion, subtitle: subtitleText
          })
        }
      ];
      const deepseek = o.deepseekFn || callDeepSeek;
      const resp = await deepseek({
        apiKey: o.apiKey,
        model: o.model,
        baseUrl: o.baseUrl,
        messages,
        maxTokens: o.maxTokens || 20000
      });
      if (resp.usage) {
        usage.prompt_tokens += Number(resp.usage.prompt_tokens) || 0;
        usage.completion_tokens += Number(resp.usage.completion_tokens) || 0;
        usage.total_tokens += Number(resp.usage.total_tokens) || 0;
      }
      const parsed = parseJsonStrict(resp.content);
      const validated = validateAnalysis(parsed.value, chunk, allowedNames);
      if (validated.comment_analysis.length) {
        merged.comment_analysis.push(...validated.comment_analysis);
      }
      merged.errors.push(...validated.errors.map((e) => `批次${i + 1}: ${e}`));
      if (!merged.video_analysis && validated.video_analysis && validated.video_analysis.summary) {
        merged.video_analysis = validated.video_analysis;
      }
      if (!merged.task_action && validated.task_action) {
        merged.task_action = validated.task_action;
      }
    }

    const analysis = {
      prompt_version: promptVersion,
      video_analysis: merged.video_analysis || {
        summary: '',
        category: '',
        is_relevant_to_space: false,
        relevance_score: 0,
        reason: 'AI 未返回视频分析'
      },
      comment_analysis: merged.comment_analysis,
      task_action: merged.task_action || { action: 'stop', reason: '' }
    };

    return {
      ok: true,
      promptVersion,
      video,
      part,
      tags,
      subtitle: subtitle || { ok: false, error: '' },
      subtitleText,
      space,
      comments,
      allCommentCount: allComments.length,
      analysis,
      usage,
      chunkCount,
      errors: merged.errors
    };
  }

  const AI_CORE = {
    DEFAULT_MODEL,
    DEEPSEEK_BASE,
    PROMPT_VERSION,
    DEFAULT_MAX_COMMENTS,
    CHUNK_SIZE,
    AI_TAG_CATALOG,
    CHANNEL_MAP,
    resolveChannel,
    isJunkShort,
    _internals: { pureMd5, encWbi, getMixinKey },
    createBiliClient,
    normalizeReply,
    prefilterComments,
    systemPrompt,
    buildUserPrompt,
    callDeepSeek,
    parseJsonStrict,
    validateAnalysis,
    runAnalysis
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = AI_CORE;
  } else if (typeof globalThis !== 'undefined') {
    globalThis.AICore = AI_CORE;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);

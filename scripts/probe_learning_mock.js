// 学习空间页测试用的 mock chrome 接口 + 样例数据
(() => {
  const sample = [
    {
      bvid: 'BV1xx411c7mD',
      title: 'Python 异步编程完整解析',
      cover: 'https://i0.hdslb.com/bfs/archive/3d9110daffe6dce41cd5c0d95e1b34ac6f0b3128.jpg',
      creatorMid: '123456',
      creatorName: '某UP主',
      duration: '06:12',
      playText: '348.2万',
      firstSeen: 1780000000000,
      lastSeen: 1780000100000,
      tags: ['编程', '教程'],
      nativeTags: [],
      rating: 4,
      note: '事件循环和协程调度讲得很清楚，适合入门。'
    },
    {
      bvid: 'BV1yy411c7dE',
      title: 'Transformer 到底是什么？',
      cover: 'https://i0.hdslb.com/bfs/archive/523cb949092dc81dfaa582dd58bc4e1b0a2d7f7c.jpg',
      creatorMid: '654321',
      creatorName: '知识区UP',
      duration: '14:05',
      playText: '120.5万',
      firstSeen: 1780000000000,
      lastSeen: 1780000200000,
      tags: ['AI'],
      nativeTags: [],
      rating: null,
      note: ''
    }
  ];
  window.__mockStore = {
    settings: { theme: 'auto', rejectTags: [], blockedCreators: [], videoTags: {} },
    videos: { 'BV1xx411c7mD': sample[0], 'BV1yy411c7dE': sample[1] }
  };
  const handle = (msg) => {
    const s = window.__mockStore;
    switch (msg.type) {
      case 'GET_FILTER_STATE': return { ok: true, settings: s.settings, stats: {} };
      case 'UPDATE_FILTER_SETTINGS': {
        Object.assign(s.settings, msg.patch || {});
        return { ok: true, settings: s.settings };
      }
      case 'ADD_REJECT_TAG': {
        const t = String(msg.tag || '').trim();
        if (t && !s.settings.rejectTags.includes(t)) s.settings.rejectTags.push(t);
        return { ok: true, settings: s.settings };
      }
      case 'REMOVE_REJECT_TAG': {
        s.settings.rejectTags = s.settings.rejectTags.filter((t) => t !== String(msg.tag || ''));
        return { ok: true, settings: s.settings };
      }
      case 'ADD_BLOCKED_CREATOR': {
        const mid = String(msg.mid || '').trim();
        const name = String(msg.name || '').trim();
        if (mid && !s.settings.blockedCreators.some((c) => String(c.mid) === mid)) {
          s.settings.blockedCreators.push({ mid, name, reason: String(msg.reason || ''), createdAt: Date.now() });
        }
        return { ok: true, existed: false, settings: s.settings };
      }
      case 'GET_LEARNING_VIDEOS': {
        let list = Object.values(s.videos).map((v) => Object.assign({}, v, { tags: (s.settings.videoTags[v.bvid] || {}).tags || v.tags || [] }));
        return { ok: true, videos: list };
      }
      case 'GET_VIDEO_NATIVE_TAGS': {
        if (window.__mockNativeFail) return { ok: true, tags: [], error: 'B站返回码 -412' };
        const native = {
          'BV1xx411c7mD': [{ tag_id: 1, name: '搞笑' }, { tag_id: 2, name: '娱乐' }, { tag_id: 3, name: '沙雕' }],
          'BV1yy411c7dE': [{ tag_id: 4, name: 'AI' }, { tag_id: 5, name: '科普' }]
        };
        const tags = native[msg.bvid] || [];
        if (s.videos[msg.bvid]) s.videos[msg.bvid].nativeTags = tags.map((t) => t.name);
        return { ok: true, tags };
      }
      case 'UPDATE_VIDEO_LOCAL': {
        const v = s.videos[msg.bvid] || { bvid: msg.bvid };
        if (msg.rating !== undefined) v.rating = msg.rating;
        if (msg.note !== undefined) v.note = msg.note;
        s.videos[msg.bvid] = v;
        return { ok: true, video: v };
      }
      case 'REMOVE_LEARNING_VIDEO': {
        delete s.videos[msg.bvid];
        return { ok: true };
      }
      default: return { error: 'unknown ' + msg.type };
    }
  };
  window.chrome = {
    runtime: {
      sendMessage: (msg, cb) => { try { cb(handle(msg)); } catch (e) { cb({ error: String(e) }); } },
      lastError: null
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      onChanged: { addListener: () => {} }
    }
  };
  return 'mock ready';
})()

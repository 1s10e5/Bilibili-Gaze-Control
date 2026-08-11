// 视频页标签黑名单测试用的 mock chrome（默认关闭，支持 storage 变更事件）
(() => {
  const store = {
    bcrf_settings: {
      enabled: false,
      observationMode: true,
      hideAds: true,
      hideBlockedCreators: true,
      hideRejectedTags: true,
      theme: 'auto',
      rejectTags: [],
      blockedCreators: [],
      videoTags: {}
    }
  };
  const listeners = [];
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const handle = (msg) => {
    const s = store.bcrf_settings;
    switch (msg.type) {
      case 'GET_FILTER_STATE': return { ok: true, settings: clone(s), stats: {} };
      case 'UPDATE_FILTER_SETTINGS': {
        Object.assign(s, clone(msg.patch || {}));
        for (const fn of listeners) fn({ bcrf_settings: { newValue: clone(s) } }, 'local');
        return { ok: true, settings: clone(s) };
      }
      case 'ADD_REJECT_TAG': {
        const t = String(msg.tag || '').trim();
        if (t && !s.rejectTags.includes(t)) s.rejectTags.push(t);
        return { ok: true, settings: clone(s) };
      }
      case 'REMOVE_REJECT_TAG': {
        s.rejectTags = s.rejectTags.filter((t) => t !== String(msg.tag || ''));
        return { ok: true, settings: clone(s) };
      }
      case 'GET_VIDEO_NATIVE_TAGS': return { ok: true, tags: [] };
      case 'SAVE_VIDEO_NATIVE_TAGS': {
        if (!window.__vtagSaved) window.__vtagSaved = {};
        window.__vtagSaved[msg.bvid] = msg.tags;
        return { ok: true };
      }
      case 'OPEN_LEARNING_PAGE':
      case 'OPEN_OPTIONS_PAGE':
        return { ok: true };
      default: return { error: 'unknown ' + msg.type };
    }
  };
  window.chrome = {
    runtime: {
      sendMessage: (msg, cb) => { try { cb(handle(msg)); } catch (e) { cb({ error: String(e) }); } },
      lastError: null
    },
    storage: {
      local: {
        get: async (key) => {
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
      },
      onChanged: { addListener: (fn) => listeners.push(fn) }
    }
  };
  window.__vtagStore = store;
  return 'mock ready';
})()

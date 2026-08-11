// AI 分析页渲染测试用 mock chrome 接口 + 样例数据
(() => {
  window.__aiMock = {
    settings: {
      apiKey: 'sk-test-123456',
      model: 'deepseek-v4-flash',
      baseUrl: 'https://api.deepseek.com',
      maxComments: 100,
      confidenceMin: 0.6,
      writeAiRecords: true
    },
    analyses: [
      {
        analysis_id: 'ai_BV1PwBuBtEZo_p1_1786000000000',
        target_type: 'video',
        target_id: 'BV1PwBuBtEZo',
        part_index: 1,
        space_id: 'default',
        model: 'deepseek-v4-flash',
        prompt_version: 'comment_analyzer_v1',
        created_at: 1786000000000,
        meta: { bvid: 'BV1PwBuBtEZo', title: 'Trae 保姆级教程', partName: '01_Trae课程介绍', commentCount: 28, allCommentCount: 28 },
        usage: { prompt_tokens: 2543, completion_tokens: 3552, total_tokens: 6095 },
        result: {
          prompt_version: 'comment_analyzer_v1',
          video_analysis: { summary: 'Trae AI编程工具保姆级入门教程', category: '编程教程', is_relevant_to_space: true, relevance_score: 1, reason: '默认空间无关键词限制' },
          comment_analysis: [
            { rpid: '309844684561', tags: [{ name: '提出问题', confidence: 0.85 }] },
            { rpid: '284841752033', tags: [{ name: '喜欢的', confidence: 0.8 }, { name: '有威望的', confidence: 0.65 }] }
          ],
          task_action: { action: 'stop', reason: '单视频测试' }
        }
      }
    ],
    analyzeResult: null,
    tasks: [
      {
        task_id: 'task_mock_1',
        space_id: 'default',
        space_name: '默认空间',
        source: 'recommendation',
        partition: '知识',
        analyzeComments: true,
        limits: { max_videos: 5, max_comments_per_video: 100, max_tokens: 0, max_duration_minutes: 0 },
        status: 'running',
        stopReason: '',
        createdAt: 1786000000000,
        updatedAt: 1786000000000,
        startedAt: 1786000000000,
        finishedAt: 0,
        processed: [
          { bvid: 'BV1AAA', title: 'Python 异步教程', partition: '知识', status: 'ok', reason: '', analysisId: 'x', commentCount: 20, taggedCount: 5, recordsWritten: 5, tokens: 3000, createdAt: 1786000000000 },
          { bvid: 'BV2BBB', title: '某娱乐视频', partition: '娱乐', status: 'skipped', reason: '分区/标签不匹配（娱乐）', analysisId: '', commentCount: 0, taggedCount: 0, recordsWritten: 0, tokens: 0, createdAt: 1786000000000 },
          { bvid: 'BV3CCC', title: '黑名单视频', partition: '美食', status: 'skipped', reason: '视频在空间黑名单', analysisId: '', commentCount: 0, taggedCount: 0, recordsWritten: 0, tokens: 0, createdAt: 1786000000000 }
        ],
        usage: { prompt_tokens: 1500, completion_tokens: 1500, total_tokens: 3000 },
        skipped: 2,
        queue: [],
        cursor: { freshIdx: 2 }
      }
    ]
  };
  const handle = (msg) => {
    const m = window.__aiMock;
    switch (msg.type) {
      case 'AI_GET_SETTINGS': return { ok: true, settings: m.settings };
      case 'AI_SAVE_SETTINGS': { Object.assign(m.settings, msg.settings || {}); return { ok: true, settings: m.settings }; }
      case 'GET_SPACES': return { ok: true, spaces: [
        { id: 'default', name: '默认空间', icon: '◎', aiCriteria: '只标记与技术相关评论', aiStrictness: 3 },
        { id: 'strict', name: '严格模式', icon: '◇', aiCriteria: '忽略广告，引战必标', aiStrictness: 5 }
      ] };
      case 'SAVE_SPACE': {
        const sp = msg.space || {};
        m.spaces = m.spaces || [];
        const i = m.spaces.findIndex((x) => x.id === sp.id);
        if (i >= 0) m.spaces[i] = sp;
        else m.spaces.push(sp);
        return { ok: true, spaces: m.spaces };
      }
      case 'AI_GET_ANALYSES': {
        const list = msg.bvid ? m.analyses.filter((a) => a.target_id === msg.bvid) : m.analyses;
        return { ok: true, list };
      }
      case 'AI_DELETE_ANALYSIS': {
        m.analyses = m.analyses.filter((a) => a.analysis_id !== msg.analysisId);
        return { ok: true };
      }
      case 'AI_ANALYZE_VIDEO': {
        if (m.analyzeResult) return m.analyzeResult;
        return {
          ok: true,
          analysisId: 'ai_mock_1',
          space: { id: 'default', name: '默认空间' },
          video: { title: 'Trae 保姆级教程（mock）', bvid: 'BV1PwBuBtEZo' },
          part: { page: 1, part: '01_Trae课程介绍', duration: 378 },
          tags: ['AI编程', 'Trae'],
          subtitle: { ok: true, lan: 'ai-zh', lines: ['大家好', '今天我们讲 Trae'], error: '' },
          evaluation: { criteria: '只标记与技术相关评论', strictness: 3 },
          commentCount: 28,
          allCommentCount: 28,
          analysis: {
            prompt_version: 'comment_analyzer_v1',
            video_analysis: { summary: 'mock 分析结果', category: '编程教程', is_relevant_to_space: true, relevance_score: 0.96, reason: 'mock' },
            comment_analysis: [{ rpid: '309844684561', tags: [{ name: '提出问题', confidence: 0.9 }] }],
            task_action: { action: 'stop', reason: '' }
          },
          usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 },
          chunkCount: 1,
          errors: [],
          recordsWritten: 2
        };
      }
      case 'AI_TASK_LIST': return { ok: true, tasks: m.tasks };
      case 'AI_TASK_CREATE': {
        const t = {
          task_id: 'task_new_' + Date.now(),
          space_id: msg.spaceId || 'default',
          space_name: '默认空间',
          partition: msg.partition || '',
          analyzeComments: msg.analyzeComments !== false,
          limits: { max_videos: msg.maxVideos || 5, max_comments_per_video: msg.maxComments || 100, max_tokens: 0, max_duration_minutes: 0 },
          status: 'idle',
          stopReason: '', createdAt: Date.now(), updatedAt: Date.now(), startedAt: 0, finishedAt: 0,
          processed: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, skipped: 0, queue: [], cursor: { freshIdx: 1 }
        };
        m.tasks.unshift(t);
        return { ok: true, task: t };
      }
      case 'AI_TASK_START': case 'AI_TASK_RESUME': {
        const t = m.tasks.find((x) => x.task_id === msg.taskId);
        if (t) { t.status = 'running'; t.startedAt = t.startedAt || Date.now(); }
        return { ok: true, task: t };
      }
      case 'AI_TASK_STEP': {
        const t = m.tasks.find((x) => x.task_id === msg.taskId);
        if (t && t.status === 'running') {
          const last = { bvid: 'BV4DDD', title: '新增分析视频', partition: '知识', status: 'ok', reason: '', analysisId: 'y', commentCount: 30, taggedCount: 6, recordsWritten: 6, tokens: 4000, createdAt: Date.now() };
          t.processed.push(last);
          t.usage.total_tokens += 4000;
          if (t.processed.filter((p) => p.status === 'ok').length >= t.limits.max_videos) {
            t.status = 'done';
            t.stopReason = '达到视频个数限制';
            t.finishedAt = Date.now();
          }
          return { ok: true, task: t, last };
        }
        return { ok: true, task: t };
      }
      case 'AI_TASK_STOP': {
        const t = m.tasks.find((x) => x.task_id === msg.taskId);
        if (t) { t.status = 'paused'; t.stopReason = '用户暂停'; }
        return { ok: true, task: t };
      }
      case 'AI_TASK_DELETE': {
        m.tasks = m.tasks.filter((x) => x.task_id !== msg.taskId);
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
  return 'ai mock ready';
})()

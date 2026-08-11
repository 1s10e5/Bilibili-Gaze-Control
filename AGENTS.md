# AGENTS.md — Bilibili 评论信誉增强插件（MVP v0.1）

> 本文档用于向接手同事同步当前工作状态。需求文档见同目录 `Bilibili_Comment_Reputation_Plugin_MVP_v0.1.md`。

---

## 1. 项目概述

一个 Chrome 浏览器扩展（Manifest V3），为 B 站（bilibili.com）视频评论区提供"用户自主标记 → 本地评论信誉辅助"功能。

- 完全本地运行：数据保存在浏览器 IndexedDB 中，不连接任何云端服务器。
- 核心理念：不判断人格、不判断身份、不替代用户做决定，只提供其他用户留下的标记行为背景信息。
- 代码目录：`extension/`（尚未打包，以"加载已解压的扩展程序"方式运行）。

## 2. 当前已实现的功能

1. **评论标签按钮**：每条评论操作区（点赞/踩/回复旁）新增 `+` 按钮，点击弹出标签选择菜单。
2. **默认标签 15 个**（按正向/中性/负向分组）：
   - 正向：有趣的、欢乐的、搞笑的、水平高的、有威望的、正确的
   - 中性：喜欢的、疑惑、争议、奇怪的
   - 负向：虚假的、引战的、反串的、水平低的、错误的
3. **标签记录**：保存"谁标记了谁"（标记者 UID + 被标记者 UID + 评论 ID + 标签 + 时间）。同一用户对同一评论同一标签再次点击 = 撤销自己的记录。
4. **评论级标签显示**：评论下方最多显示 4 个标签（按数量排序），超出显示 `…`；带质疑数显示。
5. **用户级历史统计**：根评论作者信息旁显示该用户全部历史标记的 Top4（hover 看更多）。
6. **质疑机制**：用户不能删除他人标签，只能"质疑"；chips 上显示质疑数。
7. **信誉排序增强**：页面右下角开关，按 `作者标签分 + 评论标签分` 重排已加载评论（不替换 B 站原生排序，默认关闭）。
8. **导入 / 导出**：导出 `comment_database.json`（含 `exportedBy` 导出者元数据）；导入时已存在记录跳过、新记录加入、不覆盖已有数据。
9. **标记可视化页**（扩展页面，从 popup 打开）：
   - 按标记者 UID 区分：总标记数、Top4 标签占比、涉及视频数
   - 标记者明细以**视频（BV 号）为分组、可折叠**，展示对哪个用户、哪条评论、打了什么标签
   - 按**目标 UID 反向查询**其收到的全部评价
   - 每条标记显示**导出者**（本地创建 / 导出者 UID），支持反向追溯

## 3. 技术栈与架构

- **Chrome Extension Manifest V3**，要求 Chrome ≥ 111（使用了 `content_scripts.world: "MAIN"`）。
- **技术**：原生 JavaScript（无构建工具）、IndexedDB、chrome.runtime 消息。
- **权限**：仅 `storage`；`host_permissions: https://*.bilibili.com/*`。

### 关键架构决策（接手必读）

B 站评论区已全面 **Web Component + Shadow DOM** 化，评论 ID/UID 只存在于页面脚本设置在自定义元素实例上的 `__data` 属性，**隔离世界（ISOLATED world）读不到**。因此采用双 content script：

| 文件 | world | 职责 |
|---|---|---|
| `content/content-main.js` | MAIN（页面环境） | 提取 `el.__data`（rpid/mid/uname/avatar/content），写入共享的 `data-bcr-*` DOM 属性；不使用任何 chrome API |
| `content/content.js` | ISOLATED | 评论识别、`+` 按钮、标签/统计 UI、排序、与 background 消息通信 |

- 数据层放在 **Service Worker**（`background.js`）的 IndexedDB 中（扩展源内），popup 与可视化页同源直接共享。
- 内容脚本不直接读写 DB，全部通过 `chrome.runtime.sendMessage` 转发；SW 用 `return true` 支持异步响应。
- 身份标识一律用 **B 站 UID（mid）**，不用昵称（昵称可改）。当前用户取 `DedeUserID` cookie，未登录时生成本地匿名 ID（`anon_xxx`，存 chrome.storage）。

### 目录结构

```
extension/
├── manifest.json
├── background.js              # Service Worker：IndexedDB 全部逻辑 + 消息路由
├── content/
│   ├── content-main.js        # 主世界桥接（读 __data → data-bcr-* 属性）
│   ├── content.js             # 隔离世界：UI + 交互
│   └── content.css            # 页面内轻 DOM 样式（菜单/排序条）
├── popup/
│   ├── popup.html / popup.css / popup.js   # 身份、统计、导入导出、打开可视化
└── visualization/
    ├── visualization.html / visualization.css / visualization.js  # 标记可视化页
```

## 4. 数据库设计（IndexedDB，库名 `bcr_db`，版本 1）

| 表 | 主键 | 说明 |
|---|---|---|
| `users` | user_id | 被标记用户快照（昵称/头像/first_seen/last_seen） |
| `comments` | comment_id | 评论（video_id=BV 号、user_id、content、time） |
| `tags` | tag_id | 标签类型（name/category/weight），建库时写入 15 个默认标签；`GET_TAGS` 发现为空会自动补种（兼容旧库） |
| `records` | record_id | 核心记录：`creator_id`（标记者）、`target_user_id`、`comment_id`、`tag_id`、`create_time`、`exported_by`（导出者）、`imported_at`。record_id = `${creator_id}_${comment_id}_${tag_id}`，天然保证 A/B 两人对同一评论打同一标签 = 两条独立记录 |
| `challenges` | challenge_id | 质疑记录（record_id、creator_id、time） |

注意：新增字段（如 `exported_by`）无需升版本；旧记录缺字段时展示层需做兜底（已处理）。

## 5. 消息协议（content/popup → background）

| type | 说明 |
|---|---|
| `SET_CURRENT_USER` / `GET_CURRENT_USER` | 设置/读取当前用户 UID |
| `GET_OR_CREATE_ANON_ID` | 获取/生成匿名 ID |
| `GET_TAGS` | 获取全部标签（空则自动补种默认标签） |
| `QUERY_COMMENTS` | 按评论 ID 查标签聚合（含质疑数、我的已标/已质疑） |
| `QUERY_USERS` | 按 UID 查用户历史标记统计 |
| `ADD_RECORD` | 添加/撤销标签记录（同一记录存在则删除=撤销） |
| `TOGGLE_CHALLENGE` | 添加/撤销质疑 |
| `DB_STATS` | 各表条数 |
| `EXPORT` | 全量导出（含 exportedBy 元数据，版本 v2） |
| `IMPORT` | 导入合并（已存在跳过；为新记录补 exported_by/imported_at） |

## 6. 接手后需要知道的主要事项

### 加载与测试
1. `chrome://extensions` → 开启"开发者模式" → "加载已解压的扩展程序" → 选择 `extension/` 目录。
2. 修改代码后需点扩展卡片上的"重新加载"。
3. 打开 B 站任意视频页，滚动到评论区（评论区懒加载），点评论旁 `+` 打标签；刷新页面验证标签仍在。
4. 可视化页入口：扩展图标 popup → "打开标记可视化"。

### 已做的验证
- 已通过浏览器自动化实测确认：评论 DOM 结构、`__data` 字段提取（41 主评论 + 16 楼中楼全部成功）、操作区结构、`DedeUserID` 可读。
- 代码已通过 VS Code 语言诊断（无语法错误）。

### 环境限制（本机开发时）
- 本机 PowerShell 执行策略禁止运行脚本，**无法用终端跑任何命令**（含 node 语法检查）。改用 VS Code 的 GetDiagnostics 校验语法。
- 图标未生成（manifest 未配置 icons，Chrome 显示默认图标；如需要，生成 16/48/128 PNG 放 `extension/icons/` 并在 manifest 引用）。

### 已知风险 / 注意点
- **B 站 DOM 可能改版**：评论结构选择器集中在 `content-main.js` 的 `collectCommentEls` 与 `content.js` 的 `processThread`/`renderComment`。改版时优先找 `#feed`、`bili-comment-renderer`、`bili-comment-reply-renderer`、`#footer bili-comment-action-buttons-renderer`。
- 信誉排序仅对"已加载"的评论生效，不处理 B 站分页/无限滚动的新增排序；不修改 B 站自身排序。
- 旧版本创建的记录无 `exported_by` 字段，可视化中只显示标记者。
- 导入的去重按主键（record_id/user_id 等）判断。

### 需求文档明确"第一版不做"的功能（勿加）
自动判断水军、AI 判断真假、自动封禁用户、公开排行榜、云端共享数据库、自动贴人格标签。

## 7. 学习过滤器模块（V0.1，新增于 2026-08-10）

需求与设计讨论见 `readme.md`，技术规格见 `Bilibili_Learning_Filter_V0.1_Spec.md`。
作为同一插件的第二个模块，与评论模块共存，互不影响。

### 已实现

1. **首页推荐流识别**：`content/feed-main.js`（MAIN 世界，读组件 `__data` → 写 `data-bcrf-*`）+ `content/feed.js`（隔离世界，多策略识别卡片，兜底轻 DOM 解析）。
2. **本地过滤规则**（chrome.storage.local，key `bcrf_settings`）：
   - 拒绝标签 `rejectTags`（标题关键词 / 视频标签双匹配）
   - UP 主黑名单 `blockedCreators`（优先 mid 匹配）
   - 广告规则 `isAdvertisement`（文本关键词 + 无视频链接 + 容器特征，独立维护）
3. **静默隐藏**：`display:none` + `data-bcrf-reason`，不删除 DOM、不弹窗。
4. **观察模式**（默认开启）：只记录不隐藏，卡片右上角出现"将被过滤"角标。
5. **页面操作**：卡片悬浮"＋标签 / 拉黑UP / 隐藏"；底部控制条可切换 观察/过滤 并打开设置。
6. **选项页** `options/options.html`：规则管理、观察日志（上限 300 条）、统计、导入导出 `filter_config.json`（合并不覆盖）。
7. **popup 集成**：学习过滤器今日发现/过滤统计 + 打开设置入口；角标显示今日过滤数。
8. **图像识别工具** `scripts/vision_api.py`（阿里云百炼 qwen-vl-plus 优先，小米 mimo-v2.5 兜底，纯标准库）。仅开发工具，不参与运行时过滤；AI 只建议、用户确认。

### 消息协议（新增）

| type | 说明 |
|---|---|
| `GET_FILTER_STATE` | 读取设置 + 统计 |
| `UPDATE_FILTER_SETTINGS` | 局部更新设置（enabled/observationMode/hide*） |
| `ADD_REJECT_TAG` / `REMOVE_REJECT_TAG` | 拒绝标签增删 |
| `ADD_BLOCKED_CREATOR` / `REMOVE_BLOCKED_CREATOR` | 黑名单增删（mid 去重） |
| `SET_VIDEO_TAG` | 视频标签添加/移除（bvid + tag + action） |
| `RECORD_FILTER_EVENTS` | 批量上报发现/过滤事件（统计 + 日志） |
| `GET_FILTER_LOG` / `CLEAR_FILTER_LOG` | 观察日志 |
| `RESET_FILTER_STATS` | 重置今日统计 |
| `EXPORT_FILTER_CONFIG` / `IMPORT_FILTER_CONFIG` | 配置导入导出（合并规则见规格 §13） |
| `OPEN_OPTIONS_PAGE` | content script 打开选项页 |

### 已知风险 / 注意点

- **B 站首页 DOM 可能改版**：识别选择器集中在 `feed-main.js` 的 `cardCandidates` / `looksLikeCard` 与 `feed.js` 的 `collectCards` / `extractInfo`。改版时优先检查 `bili-video-card`、`.feed-card`、`a[href*="/video/BV"]`。
- 只处理**首页推荐流**（`IS_HOME` 判断），动态/热门/分区页未启用，后续扩展。
- 卡片可能被 B 站无限滚动复用：`processCards` 按 bvid 变化重置卡片再判断。
- 统计按"会话内 BV 去重"，刷新页面会再次累计当日"发现"。
- 广告识别为启发式，可能有误判；观察模式 + 手动隐藏可缓解。
- 视觉脚本需注意 API 密钥安全与调用费用（默认 qwen-vl-plus 最便宜）。

### 待办（学习过滤器）

- [ ] 在真实 Chrome 中验证首页卡片识别与过滤效果（本机无法直接打开 B 站实测）
- [x] V0.2 学习空间页面（浅色/深色主题、视频列表、保留原因、本地评分笔记）
- [ ] 视觉识别脚本接入"AI 标签建议"流程（用户确认后写入 videoTags）

### V0.1 修复记录（2026-08-10，真实页面验证）

此前"滚动后新卡片不处理"的根因：

1. B 站首页卡片是**轻 DOM 的 `div.bili-video-card`**（无自定义元素、无 Shadow DOM），原 `looksLikeCard` 只匹配 `video-card`/`feed-card` 精确类名，未匹配 `bili-video-card` → 大部分卡片（尤其滚动新增的）识别不到。
2. UP 主链接是协议相对地址 `//space.bilibili.com/xxx`，原选择器 `a[href*="/space/"]` 与正则不匹配 → mid/uname 提取失败。

修复：`looksLikeCard` 增加 `bili-video-card`/`bili-feed-card` 类名与标签；UP 主选择器改为 `a[href*="space.bilibili.com"]`，正则兼容协议相对地址，并从 UP 主文本剥离尾部发布时间（`· 08-08`/`· 昨天`）；未识别卡片不再永久标记，允许懒加载后重试；增加滚动事件兜底扫描。

验证：`scripts/e2e_feed_test.mjs` 在无头 Chrome + 真实 B 站首页注入真实脚本，确认观察模式（发现 33/将过滤 4）、过滤模式（隐藏 3：拒绝标签 2 + 广告 1）、滚动后发现数持续增长（36→47）全部正常。

## 8. 学习空间模块（V0.2，新增于 2026-08-10）

页面：`extension/learning/learning.html`（css/js 同目录）。展示经过过滤的"学习视频池"。

### 数据与消息

- 池数据：`chrome.storage.local` 的 `bcrf_videos`（bvid → {bvid,title,cover,creatorMid,creatorName,duration,playText,firstSeen,lastSeen,rating,note}）。
- 入池规则：`RECORD_FILTER_EVENTS` 中 action=kept 且无命中原因的视频入池/更新；被过滤或命中规则后移出池（池始终反映"当前通过过滤"的视频）。
- 主题：`bcrf_settings.theme`（auto/light/dark），学习页默认跟随系统，可手动切换并持久化。
- 新增消息：`GET_LEARNING_VIDEOS`（搜索/分类）、`UPDATE_VIDEO_LOCAL`（评分 1-5 星 + 一句话笔记）、`REMOVE_LEARNING_VIDEO`、`OPEN_LEARNING_PAGE`。
- 入口：popup"打开学习空间"按钮；B 站首页底部控制条"学习"按钮。

### 页面功能

- 浅色/深色主题（CSS 变量，`data-theme` 切换）。
- 视频卡片网格：封面/时长/播放量、标题、UP 主、视频标签、我的评分、笔记、保留原因。
- 搜索（标题/UP 主/BV）+ 按标签分类筛选。
- 详情弹窗：星级评分、一句话笔记（本地保存）、在 B 站打开、移出学习空间。
- 详情弹窗快捷操作（2026-08-10 新增）：
  - 点击 UP 主名称 → 弹出拉黑原因菜单（默认原因：营销号、虚假信息、传播不良情绪、引战、低质内容 + 自定义），确认后调用 `ADD_BLOCKED_CREATOR`，并同时从学习空间移出该视频。
  - 弹窗自动拉取 B 站视频页原生标签（`GET_VIDEO_NATIVE_TAGS`）与本地标签合并显示；原生标签缓存进 `bcrf_videos[bvid].nativeTags`（内存缓存 10 分钟，仅成功结果入缓存），仅作展示。
  - 原生标签为**四级数据源链**（任一成功即用）：`x/tag/archive/tags` → `x/web-interface/view/detail` 的 Tags → `x/web-interface/view` 分区名 → 视频页 `<meta keywords>`/`__INITIAL_STATE__.videoData.tname`；全部失败才报错。
  - 请求**带 B 站 Cookie**（先 `credentials:'include'` 访问 B 站首页预热 buvid，再请求接口），规避 B 站风控返回的 `-400 请求错误`。若用户环境仍报 -400，下一步需实现 WBI 签名（nav 接口取 wbi keys + w_rid）。
- 标签拉取带 8 秒后台超时 + 9 秒页面兜底超时；失败显示"加载失败（原因）+ 重试"；标签接口明确成功但为空时显示"该视频暂无标签"，不再无限"加载中"。

### 视频页标签黑名单（v0.2.3 新增）

策略调整：**拒绝标签黑名单的添加入口从学习空间移到视频页**（学习空间弹窗的标签改为纯展示）。

- 新增内容脚本 `extension/content/video-tags.js`（ISOLATED，仅视频页生效）。
- 在视频页标签面板 `.tag-panel` 的每个 `a.tag-link` 上：左键点击 = 加入/移出拒绝标签黑名单；已拉黑的标签显示红色背景 + "✓ 已拉黑"；面板末尾显示提示文字。
- 兜底：若找不到 `.tag-panel`（B 站改版），则在评论区（`#commentapp`/`bili-comments`）上方用 `GET_VIDEO_NATIVE_TAGS` 渲染自定义标签行，行为相同。
- 学习空间弹窗中的标签展示（本地 + B 站原生），并支持单击加入/移出拒绝黑名单（v0.3.0 恢复）。

### 学习空间按拒绝标签静默隐藏（v0.2.4）

- `GET_LEARNING_VIDEOS` 现在会过滤：视频标签（本地 `videoTags` + B 站原生 `nativeTags`）命中**任一**拒绝标签 → 从返回列表静默隐藏（不删除数据，取消拉黑后自动恢复）。
- 返回 `hiddenCount`，学习页计数行显示"已按拒绝标签隐藏 N"。
- 后台对缺失原生标签的学习池视频做**渐进补拉**（并发 3、8 秒超时、内存缓存），完成后写回 `bcrf_videos` → 学习页监听 `chrome.storage.onChanged` 自动刷新。
- 学习页同时监听 `bcrf_settings` 变化：在视频页拉黑/取消标签后，回到学习空间自动重新过滤。

### 标签提取与 BV 号大小写修复（v0.2.6，重要）

**BV 号大小写敏感**：B 站 BV 号是大小写混合（如 `BV1fvuP6TEfP`），此前后台所有 bvid 处理都 `.toUpperCase()`，
导致保存/更新/删除标签时按大写 BV 查记录永远匹配不上（标签根本存不进去）。已全部改为保持原样。

标签提取改为三级通道（任一成功即写入 `bcrf_videos[bvid].nativeTags`）：

1. **视频页 DOM**（`video-tags.js`，最可靠）：直接从 `.tag-panel` 读取现成标签 → `SAVE_VIDEO_NATIVE_TAGS`，零接口请求；
2. **首页主世界预取**（`feed-main.js`）：主世界用页面上下文 fetch 标签接口（带用户 Cookie，绕开 SW 风控），
   结果写入 `data-bcrf-native-tags` 属性 → `feed.js` 对保留视频调用 `SAVE_VIDEO_NATIVE_TAGS`（每会话上限 60 个）；
3. **后台多源链**（`GET_VIDEO_NATIVE_TAGS`，学习页兜底）：4 个来源，失败时学习页显示原因 + "打开视频页同步标签"按钮。

新增消息：`SAVE_VIDEO_NATIVE_TAGS {bvid, tags[]}`（内容脚本页面上下文获取标签后写入学习记录）。

## 主开关与左下角边缘控件（v0.3.0）

**默认全部关闭**：首页过滤、卡片操作、视频页标签拉黑、评论区标签 UI 全部不生效，只有用户主动开启后才工作。

- `bcrf_settings.enabled` 默认 `false`；老版本升级后一次性强制关闭（标记 `__offByDefaultV30`）。
- **首页**左下角悬浮边缘控件（`.bcrf-edge`，鼠标靠近展开，默认收起）：
  - 关闭状态显示"学习过滤：已关闭 / 默认不启用"，按钮：开启 / 学习 / 设置；
  - 开启后显示观察/过滤状态、发现与过滤计数，按钮：改为观察|过滤 / 学习 / 设置。
- **视频页**左下角同款控件（标签"评论标签"）：
  - 关闭状态显示"评论标签：已关闭"；开启后评论区显示"＋"添加标签与已有标签（content.js），视频页标签面板可点击拉黑（video-tags.js）。
- 主开关为**全局共享**：任一页面开启/关闭，所有页面同时生效；内容脚本监听 `chrome.storage.onChanged` 即时响应。
- feed.js 关闭时不处理任何卡片（不附加操作按钮、不隐藏、不计数）；开启后 `reapplyAll` + 定时扫描立即生效。
- content.js 关闭时移除已注入的评论标签 UI（＋按钮、标签行、用户统计），开启后重新渲染。
- video-tags.js 关闭时不绑定标签、不保存标签、不显示提示；开启后绑定并保存。
- 学习空间显示"未开启"提示条（`#off-banner`），指引用户到 B 站页面左下角开启。

### 已验证

学习页渲染与交互（主题切换、打分、笔记保存、移除、标签加黑名单、UP 主拉黑）已通过无头 Chrome + mock 数据验证；V1.0 的服务器简评/评分（Top Review、平均分）仍为预留，未实现。

## 9. 空间模块（V0.3X，新增于 2026-08-11）

> 浏览器 manifest 版本号现为 `0.3.1`。此前 manifest 写 `0.3.0` 属命名错误（当时实际只到 V0.2 学习空间 + 主开关），
> 本版本按规划中的 V0.3（空间 + 空间评论信誉 + 评论排序）落地，命名为 **V0.3X**。

设计来源：`V0.3.txt`（V0.3-A 空间 / V0.3-B 空间评论信誉 / V0.3-C 评论排序 / V0.3-D 保留 B站原始排序）。
**不涉及 AI、服务器、跨用户信誉、评价者信誉、复杂统计、自动标签**（规划明确"暂时不做"）。

### 核心概念

> 空间决定"在哪里判断"：视频命中某空间后，其评论区使用的标签、用户信誉和排序权重都来自该空间；
> 评论者信誉是"这个人在这个空间里过去说得怎么样"，不是全局人格判断。

### 已实现

1. **空间 CRUD**（页面 `extension/spaces/spaces.html`，popup"管理空间"打开）：
   - 内置"默认空间"（`id=default`，不可删除，兜底）＋ 用户自定义空间（可创建/改名/删除）。
   - 每个空间：匹配关键词（分区名或视频标签，`includedKeywords`）、排除关键词（`excludedKeywords`，优先）、
     视频黑名单（bvid）、UP 主黑名单（mid）、评论排序权重（合计 100%，默认 40/35/15/10）。
2. **视频 → 空间匹配**：视频页主世界读取 `__INITIAL_STATE__.videoData.tname`（兜底 `<meta keywords>`）写入
   `data-bcr-video-tname`；隔离世界取分区名＋页面 `.tag-panel` 标签调 `MATCH_VIDEO_SPACE`。
   用户空间按创建顺序首个命中即用；全部未命中 → 默认空间。SPA 导航后自动重新匹配。
3. **空间化评论标记**：`records` 新增 `space_id` 与 `strength`（1=轻微/2=普通/3=明显，权重 ×0.5/×1/×1.5）。
   `record_id = ${space_id}_${creator}_${comment}_${tag}`；旧记录无 `space_id` 视为默认空间；
   首次在新空间标记时会清理同 (creator,comment,tag) 的旧格式记录，避免重复计数。
4. **标签三层次**：默认标签扩展为 26 个，`level` 分为 内容质量 content / 行为质量 behavior / 信息价值 value / 通用偏好 general；
   标签菜单按层次分组，顶部提供强度选择（轻微/普通/明显）。旧库标签缺 `level` 自动补齐。
5. **评论者空间信誉**：`QUERY_USERS` 支持 `spaceId`，返回该空间内 Top 标签 + 信誉分。
   `信誉 = round(100 × tanh(raw/10))`，`raw = Σ(标签权重 × 强度 × 时间衰减)`；无评价数据 = 0（中性）。
   时间衰减：1 年内 100% / 1-2 年 70% / 2-3 年 40% / 3 年以上 20%。用户统计条显示"信誉 +N"（hover 看说明）。
6. **评论质量**：`QUERY_COMMENTS` 支持 `spaceId`，返回 `quality`（标签聚合，质疑数削减，soft 归一化），
   另加"最低信息量"启发式微调（<6 字 −8、<15 字 −3、≥80 字 +4、≥200 字 +6，纯本地规则，不涉及 AI）。
7. **评论排序（V0.3-C/D）**：
   - `最终分 = 评论质量×40% + 评论者空间信誉×35% + 社区反馈×15% + 时间×10%`（权重按空间可调）。
   - 社区反馈取 B 站 `like`/`rcount`（soft 归一化）；时间因素基于 `ctime`（未知 = 中性）。
   - **三种模式**：B站排序（还原原生顺序，`data-bcr-order` 记录）/ 插件排序 / 最新。
   - 评论区顶部空间条：空间名 + 排序模式切换；插件排序下评论 hover 显示分数分解（排序解释）。
   - 降权不删除：低信誉评论只下沉，始终可见；无评价者处于中性位置。
8. **导出导入 v3**：`EXPORT` 增加 `spaces`（`version: 3`）；`IMPORT` 按空间 id 跳过已存在、新空间加入，其余合并规则不变。
9. **学习空间联动**：`GET_LEARNING_VIDEOS` 为每个视频匹配空间（按本地/原生标签关键词）并附加
   `spaceId/spaceName/spaceIcon`；bvid 或 UP 主命中该空间黑名单的视频不再返回（返回 `spaceHiddenCount`，
   学习页计数行显示"已按空间黑名单隐藏 N"）。学习页卡片显示空间徽章。
10. **可视化页**：每条标记显示所属空间（从 `bcr_spaces` 读取名称，旧记录按默认空间显示）。
11. **拒绝标签空间化（V0.3.2）**：
    - 拒绝标签条目格式：`{tag, scope:'global'}` 或 `{tag, scope:'space', spaceIds:[...]}`；旧字符串自动归一化为全局。
    - 同一标签只保留一条条目：`ADD_REJECT_TAG` 带 `spaceIds` 时按指定空间（可多个）生效，不带时全局；重复添加同标签 = 替换范围。
    - 入口：视频页标签面板 / 学习空间弹窗点击标签 → 弹出范围选择器（全局 / 指定空间多选 / 移除）；
      空间管理页每个空间有**可折叠**的"拒绝标签"区块（查看本空间生效条目、移除、直接拉黑到此空间）；
      设置页拒绝标签 chips 显示生效范围。
    - 过滤语义：全局标签在首页/学习池都生效；空间级标签仅当视频所属空间命中时生效
      （首页卡片无空间上下文，只应用全局条目）。
    - `EXPORT_FILTER_CONFIG` 升级 version 2；`IMPORT_FILTER_CONFIG` 按标签去重合并（已存在跳过）。
    - **主题适配**：范围选择器与空间页折叠区块全部使用主题 CSS 变量
      （`--fg`/`--fg-2`/`--fg-3`/`--card-bg`/`--border`/`--negative` 等，不用硬编码色值），
      浅色/深色主题下均可读；字体继承页面统一字体栈，不做加粗处理。
      空间管理页新增浅色/深色主题（右上角 ☾/☀ 切换，与学习空间共用 `bcrf_settings.theme`）。

### 消息协议（新增/扩展）

| type | 说明 |
|---|---|
| `GET_SPACES` | 读取全部空间（含默认空间） |
| `SAVE_SPACE` | 新建/更新空间（无 id 时自动生成） |
| `DELETE_SPACE` | 删除空间（默认空间不可删；其历史记录归入默认空间） |
| `MATCH_VIDEO_SPACE` | 按 分区名+视频标签 匹配空间，返回 {space, matched, keyword} |
| `ADD_REJECT_TAG` / `REMOVE_REJECT_TAG` | 扩展：ADD 支持 `spaceIds`（空=全局，有值=指定空间，替换同标签旧条目）；REMOVE 按标签移除全部范围 |
| `QUERY_COMMENTS` / `QUERY_USERS` | 新增可选 `spaceId`（缺省 default），返回空间内聚合 + 信誉/质量分 |
| `ADD_RECORD` | 新增 `spaceId`、`strength` 参数 |
| `EXPORT` / `IMPORT` | 升级到 v3，含 `spaces` |
| `GET_LEARNING_VIDEOS` | 返回 `spaceHiddenCount`，视频带空间信息 |

### 数据变更

- `chrome.storage.local` 新增 `bcr_spaces`：空间数组（内置默认空间保证存在且为首位）。
- IndexedDB `records` 新增字段：`space_id`（缺省视为 default）、`strength`（缺省 2）。无需升版本。
- IndexedDB `tags` 新增字段：`level`（content/behavior/value/general；缺省 general，读取时自动补齐）。

### 已知风险 / 注意点

- **空间匹配依赖视频分区名与页面标签**：`content-main.js` 的 `stampVideo`（`__INITIAL_STATE__`/meta keywords）
  与 `content.js` 的 `collectPageVideoTags`（`.tag-panel`）都是 DOM/页面数据依赖，B 站改版时优先检查这两处；
  匹配失败只会落到默认空间，不影响评论标记本身。
- 信誉/排序仅对**已加载**的评论生效（与旧版一致），不处理 B 站分页/无限滚动的新增排序。
- 强度与空间是 V0.3X 新字段：旧导出文件（v2 及更早）无这些字段，导入后按默认空间/普通强度处理。
- 排序权重在空间管理页可改，但需合计 100%（页面校验）。
- `data-bcr-order` 随页面会话递增；刷新页面后 B站排序模式按浏览器重新加载顺序还原。

## 10. 待办 / 开放事项

- [ ] 生成扩展图标并配置到 manifest
- [ ] 在真实 Chrome 中做一轮端到端回归（空间创建/匹配 → 空间内标记 → 信誉排序切换 → 刷新持久化 → 导入导出 → 可视化）
- [ ] 视需要：排序增强的滚动稳定性优化、可视化页筛选/导出、数据量增长的定期清理策略
- [ ] V1.0 服务器：视频简评（仅显示点赞最多的一条）、平均评分（显示评分人数）、防刷赞限频
- [ ] 视觉识别脚本接入"AI 标签建议"（用户确认后写入 videoTags）

## 11. AI 分析模块（AI Analyzer v0.1，新增于 2026-08-11）

设计文档 `v0.35.txt`（AI 只做"判断"，插件程序负责"执行"；受约束的分析器 + 结构化决策器，不是无限权限 Agent）。

### 已实现

1. **AI 核心** `extension/ai/ai-core.js`（纯 JS，无 chrome API，SW 与 Node 共用）：
   - B 站客户端：Cookie 预热、**WBI 签名**（nav 取密钥，未登录兜底用评论组件内置密钥）、
     视频信息 `x/web-interface/view`、标签 `x/tag/archive/tags`、评论 `x/v2/reply/wbi/main`（mode=3 按时间，
     多次拉取去重）＋楼中楼 `x/v2/reply/reply` 分页。
   - 评论归一化 + 预过滤（去重 / 过短 / 纯表情 / 重复内容），按时间新→旧取最新 N 条（默认 100）。
   - Prompt 三段式：System 世界规则 → 当前空间 → 视频（第 1 个分P）+ 评论 JSON；DeepSeek JSON 模式输出。
   - 结果校验：rpid 必须真实存在、标签必须在 26 个默认标签内、置信度 0~1；分批（每批 ≤120 条）。
2. **background 集成**（`background.js`）：
   - IndexedDB **v2**：新增 `ai_analyses` 存储（target_id 索引；analysis_id/target_type/model/prompt_version/result/usage/meta/created_at）。
   - 消息：`AI_GET_SETTINGS` / `AI_SAVE_SETTINGS` / `AI_ANALYZE_VIDEO` / `AI_GET_ANALYSES` / `AI_DELETE_ANALYSIS`。
   - 设置存 `chrome.storage.local`（key `ai_settings`）：apiKey/model（默认 deepseek-v4-flash）/baseUrl/maxComments/confidenceMin/writeAiRecords。
   - 可选把 AI 建议写入 `records`（`source='ai'` + confidence + model，record_id=`${space}_ai_${rpid}_${tag}`）；
     **信誉/评论质量计算已过滤 source='ai'**，AI 建议不会替代用户评价。
   - 导出/导入升级 v4：新增 `aiAnalyses`（导入跳过已存在）。
3. **AI 分析页** `extension/ai/ai.html`（css/js 同目录）：模型配置、BV+分P+空间发起分析、结果（视频分析/标签表/Token/校验提示）、历史记录（查看/删除）。
4. **popup** 新增"打开 AI 分析器"；manifest 版本 0.4.0，host_permissions 增加 `https://api.deepseek.com/*`。
5. **测试脚本** `scripts/test_ai_analyzer.mjs`（真实网络 + key.txt 的 deepseek key）：
   `node scripts/test_ai_analyzer.mjs [bvid] [partIndex] [maxComments]`，结果存 `scripts/output/ai_analysis_<bvid>_p<N>.json`。
   附带 background 路由冒烟（VM + stub chrome）。

### 已实测（2026-08-11，BV1PwBuBtEZo 第 1 P）

- 视频：`01_Trae课程介绍`（cid 34929511841，378s），UP 韩顺平，标签 7 个。
- 评论区：多 P 视频评论按 **aid** 建索引（`x/v2/reply/wbi/main?oid=aid`；用 cid 返回 -404）。
  测试环境每次只回一页 3 条根评论（all_count=1628 只是展示值），多次去重后可达 28 条（根+楼中楼+置顶）→ 全量分析。
- DeepSeek `deepseek-v4-flash`：21/28 条评论被标记，平均置信度 0.78；
  Top 标签：提出问题×11、补充知识×6、疑惑×2、搞笑的×2、喜欢的×2、有威望×2；
  Token 2543+3552=6095，耗时约 30s（flash 为推理模型，reasoning_tokens 占输出大头）。

### v0.1.1 更新（2026-08-11）

1. **修复 content.js insertBefore NotFoundError**：B 站评论区重渲染后旧 `#feed` 脱离文档，
   `getRootNode()` 返回节点自身，`root.insertBefore(bar, state.feed)` 抛错（content.js:640）。
   修复：`ensureSpaceBar` 先判 `isConnected`，并要求 `feed.parentNode === root` 才插入；
   顺带修复 `main.insertBefore(statsRow, #content)` 用 `:scope > #content` 确保直接子节点。
2. **AI 字幕纳入视频内容定义**（推进 V0.35 数据采集层）：ai-core 新增 `getAiSubtitle`，
   走 `x/player/wbi/v2`（WBI 签名）→ `subtitle.subtitles[].subtitle_url` → JSON body；
   结果截断 400 句/6000 字符放进 Prompt `video.ai_subtitle`。本测试视频（BV1PwBuBtEZo P1）无 AI 字幕轨，
   链路已验证（接口 code=0 且空字幕时优雅降级）。
3. **空间评价标准 + 严格度滑块**：
   - 空间新增字段 `aiCriteria`（用户自定义标准，原样告知 AI）与 `aiStrictness`（1=宽松…5=严格，默认 3），
     `normalizeSpace` 兜底兼容旧空间。
   - AI 页新增"空间与 AI 评价标准"卡片：空间选择、严格度滑块（1-5，含规则预览）、自定义标准文本框、保存。
   - ai-core `buildUserPrompt` 增加"评价标准"块（严格度标签 + 自定义标准 + 严格度自动规则，自定义优先）。
   - 实测：默认适中 21/28 条被标、均值 0.78；偏严格(4)＋自定义"广告标虚假的"→ 5/28 条、均值 0.84，
     并把 UP 置顶课程广告正确标为"虚假的(0.85)"。
4. **AI 历史记录持久化与可查**：
   - 历史区默认加载全部 `ai_analyses`（不依赖输入 BV），按视频分组、可按 BV/标题筛选；
   - 每条记录显示分P、评论数、标记数、模型、Prompt 版本、当时使用的严格度/自定义标准、Top 标签；
   - 分析时的评价标准与字幕状态存入 `ai_analyses.evaluation / meta.subtitle`，可追溯"当时用什么标准评的"；
   - 页面状态（最后 BV/分P/空间）持久化到 `chrome.storage.local`（key `ai_page_state`），重开页面恢复。

### v0.1.2 AI 刷视频任务（Auto Browse v0.3 / AI Agent，2026-08-11）

按 V0.35 十六/十九/二十/二十一实现：Task 由用户创建，带 limits（max_videos / max_comments_per_video /
max_tokens / max_duration_minutes），AI 只返回"判断"（next_video / stop），执行/跳转/停止都由插件程序完成。

1. **视频来源**：B 站首页推荐流 `x/web-interface/wbi/index/top/feed/rcmd`（WBI 签名，ps 可调，
   items 无分区名 → 逐条用 view 接口补全）。
2. **筛选约束**（`isVideoAllowedInSpace` + 分区检查，顺序）：
   - 限制分区：`task.partition` 命中"分区名 + 视频标签"任一（本环境 view 的 tname 常为空，标签更可靠）；
   - 空间内未拉黑：视频黑名单 / UP 主黑名单；
   - 在该空间可正常显示：排除关键词不命中；非默认空间配置了匹配关键词时需命中（与学习空间联动一致）。
3. **任务模型**（chrome.storage.local key `ai_tasks`）：{task_id, space_id/name, source:'recommendation',
   partition, analyzeComments, limits, status(idle/running/paused/done/error), stopReason,
   processed[]（每个视频：bvid/title/partition/status/reason/analysisId/commentCount/taggedCount/recordsWritten/tokens）,
   usage, skipped, queue（推荐页候选，持久化）, cursor.freshIdx}。
4. **消息协议**：`AI_TASK_CREATE / LIST / GET / START / STEP / STOP / RESUME / DELETE`。
   每步（AI_TASK_STEP）处理一个视频：拉信息 → 过滤 → DeepSeek 分析（可关评论，扫描模式更快）→
   存 ai_analysis + 写 source=ai 记录 → 更新任务。达到 max_videos / 时长 / token 限制或推荐流耗尽 → done。
5. **驱动方式**：AI 页轮询（每 3s 一步）；页面关闭则暂停，重开自动继续（任务与进度全部持久化）。
   未用 chrome.alarms（避免新增权限 + SW 生命周期不可靠），后台自动续跑留作后续增强。
6. **UI**：AI 页新增"5. AI 刷视频任务"卡片：空间 / 限制分区 / 最多 N 个 / 每视频评论数 / 是否分析评论，
   任务卡片显示进度（完成 x/N、跳过/失败数、Tokens、逐视频行与原因），支持暂停/继续/删除。

### 已实测（2026-08-11）

- `scripts/test_ai_task_lifecycle.mjs`（VM + stub，无 API 消耗）：创建"编程空间"（匹配词 编程、
  视频黑名单 BV6、UP 黑名单 mid=5），任务限制分区"知识"、最多 2 个；
  结果 BV1:ok → BV2/3/4 分区跳过 → BV6 视频黑名单跳过 → BV5 UP 黑名单跳过 → BV7:ok → done"达到视频个数限制（2）"。
- `scripts/test_ai_agent.mjs`（真实网络 + DeepSeek）：推荐流 18 条 → 6 条合格 → 分析 BV1dsut6wEvN
  （20 条评论，游戏攻略分类，标记 4 条，5720 tokens，34.7s）。结果存 `scripts/output/ai_agent_*.json`。

### v0.1.3 更新（2026-08-11，实测反馈修复）

1. **分区来源改为分区页**：B 站 view 接口在本环境经常返回空 tname，导致按 tname 过滤分区时全部跳过。
   改为：`ai-core.resolveChannel(input)` 把"分区名 / slug / 分区页网址"解析为 B 站频道
   （内置 31 个频道映射 route→tid，来自 `/c/<route>/` 页面 channelConfigMap，如 knowledge→1010、tech→1012）；
   `getChannelVideos` 走 `x/web-interface/region/feed/rcmd`（WBI 签名，display_id/page 翻页）。
   任务配置了分区 → 视频来源就是该分区页，天然满足分区约束，不再事后按 tname 过滤。
2. **扫描模式（只分析视频）修复**：原 runAnalysis 按"评论数"分批，0 条评论时循环不执行 → 从不调 AI，
   表现为"完成 · 0 tok"。已修复：0 条评论也执行一次调用（视频内容分析）。
3. **扫描模式跳过无 AI 字幕视频**：processCandidate 在扫描模式下先取 AI 字幕，无字幕 → skipped
   "无 AI 字幕（扫描模式跳过）"（本测试环境所有视频都无 AI 字幕，属环境特性；真实 B 站知识/教程区普遍有）。
4. **max tokens 可调 + 空内容重试**：AI 设置新增 `maxTokens`（默认 20000，页面可调）；
   callDeepSeek 空内容（reasoning 占满）时自动翻倍重试一次，仍空则给出明确报错（提示调大 maxTokens）。
   实测 5 次测试中首次空内容问题由重试 + 默认 20000 解决；评论模式单次最高用到 ~20000 token。
5. **BV 号超链接**：AI 页任务行、历史分组标题、结果区标题的 BV 号均可点击跳转视频页。

### v0.1.4 插件报错修复（2026-08-11，无头浏览器实测）

1. **content.js insertBefore NotFoundError（原 640 行）彻底兜底**：
   - `ensureSpaceBar` 整体包 try/catch；新增 `safeInsertBefore(parent, node, ref)`——
     ref 必须是 parent 的直接子节点才作为插入参考，否则改为追加末尾，永不抛 NotFoundError；
   - 用户统计行插入同样走 `safeInsertBefore`；排序 `appendChild` 包 try/catch；
   - video-tags.js 的兜底标签行插入同样加父子关系校验 + try/catch。
2. **顺带修复早期时序错误**（真实扩展 document_idle 不触发，但更稳健）：
   - content-main.js：`observe(document.documentElement || document)`（极早执行时 documentElement 可能为 null）；
   - content.js：init / watchVideoContext / loadSpaceContext / 空间条 中所有 `document.documentElement`、
     `document.body` 访问加判空；init 的 MutationObserver 兜底观察 `document`。
3. **验证**：`scripts/probe_content_error.mjs` 在真实视频页注入真实 content-main/content.js（mock chrome），
   滚动评论区多轮后收集异常——**NotFoundError 0 条、无任何未捕获错误 PASS**（空间条正常注入）。

### 已实测（v0.1.3）

- `scripts/test_ai_task_lifecycle.mjs`：分区解析（知识→1010、网址→tech/1012、非法→null）、
  扫描模式走分区来源且跳过无字幕、扫描 ok 条目有 token、黑名单/数量限制/删除全部 PASS。
- `scripts/test_ai_agent.mjs 0 15 知识 --scan`：知识分区 15 条 → 8 条补全信息 → 全部无字幕跳过（符合预期）。
- 扫描模式真实调用（BV1PwBuBtEZo，0 评论）：1378 tokens / 3.9s，产出视频分析（修复前为 0 tok）。
- 评论模式真实调用：20 条评论 3964 tokens / 20.4s。
- AI 页渲染（mock）：max-tokens=20000、任务行/历史/结果 BV 链接均正常。

### 已知风险 / 注意点

- **评论可达性**：若 B 站后端只返回少量根评论（本测试环境如此），"最新 100 条"按可达数据全量分析；
  真实环境分页靠 `pagination_reply.next_offset`（ai-core 已实现翻页到 is_end）。
- **WBI 密钥**：nav 未登录会返回 -101，ai-core 兜底用评论组件内置密钥；若 B 站更换密钥需更新 `FALLBACK_WBI_KEYS`。
- **费用**：AI 调用按输入/输出 token 计费，flash 推理 token 较多；max_tokens 默认 16000。
- **AI 建议不等于用户评价**：source='ai' 的记录在可视化中标注"AI 建议（置信 x%）"，不计入信誉/排序。
- 待办：AI 建议"接受/拒绝"交互（V0.2）、`next_video` 刷视频 Tool（V0.3）、服务器版 AI Provider 抽象。

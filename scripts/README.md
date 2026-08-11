# scripts — 开发工具

## vision_api.py — 图片理解工具

用于开发阶段的图片识别/分类/描述（例如 B 站封面广告识别样本验证、AI 标签建议）。
**只作为开发工具，不参与扩展运行时的过滤链路；AI 输出仅作建议，由用户确认。**

### 提供方与模型（默认阿里云百炼，失败自动切小米）

| 提供方 | 端点 | 默认模型 | 输入价格（元/千 token，近似） |
|---|---|---|---|
| 阿里云百炼 | `dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-vl-plus` | 0.0015 |
| 小米 MiMo | `api.xiaomimimo.com/v1` | `mimo-v2.5` | 0.0010 |

- 需要更高质量时用 `--model qwen-vl-max`（输入约 0.0016 元/千 token）。
- 想省钱可用 `--model qwen2.5-vl-7b-instruct`（约 0.0004 元/千 token）。
- 价格均为近似值，实际以各家控制台为准；脚本会按 usage 输出估算费用。

### 用法

```bash
python scripts/vision_api.py cover.jpg
python scripts/vision_api.py cover.jpg --prompt "这张封面是否像营销广告？只回答 是/否"
python scripts/vision_api.py cover.jpg --provider xiaomi
python scripts/vision_api.py cover.jpg --provider alibaba --model qwen-vl-max --json
python scripts/vision_api.py --list-models
```

### API Key

- 环境变量：`ALIBABA_API_KEY` / `MIMO_API_KEY`（优先级最高）
- 兜底：自动解析项目根目录 `key.txt`（`阿里云百炼：sk-...` / `小米：sk-...`）

> ⚠ `key.txt` 含真实密钥，不要提交到 git、不要外传。图片会以 base64 上传到所选云服务商，调用即产生费用与隐私暴露，按需使用。

### 已实测

2026-08-10 用 64×64 测试图验证：阿里云 `qwen-vl-plus`（¥0.0001）与小米 `mimo-v2.5`（¥0.0005）均可正确识别，自动兜底链路可用。

## 浏览器调试工具（无头 Chrome + CDP）

| 文件 | 用途 |
|---|---|
| `browser_probe.mjs` | 打开无头 Chrome 访问目标页，可滚动、注入脚本、执行表达式，输出结果与控制台日志 |
| `probe_feed_check.js` | 验证 B 站首页卡片识别/信息提取（与 feed.js 逻辑一致），常配合 `--eval-file` 使用 |
| `e2e_feed_test.mjs` | 注入 mock chrome 接口 + 真实 feed-main/feed.js，在真实 B 站首页端到端验证识别/过滤/统计/控制条 |
| `probe_learning_mock.js` / `probe_learning_check.js` / `probe_learning_interact.js` / `probe_learning_block.js` | 学习空间页渲染与交互测试（mock 数据；含标签加黑名单、UP 主拉黑） |
| `probe_video_page.js` / `probe_vtag_mock.js` / `probe_vtag_check.js` | 视频页结构探测与"标签→拒绝黑名单"交互测试 |
| `test_background_filter.mjs` | 加载真实 background.js（stub chrome/indexedDB），测试学习池按拒绝标签静默过滤逻辑 |
| `probe_comments.mjs` | 无头 Chrome 抓取视频页真实评论请求（确认 WBI 端点/参数与 Shadow DOM 结构） |
| `probe_feed_api.mjs` | 无头 Chrome 抓取首页推荐流 API（确认 `wbi/index/top/feed/rcmd` 端点与参数） |
| `probe_channel.mjs` | 无头 Chrome 抓取分区页（/c/<route>/）数据接口与频道映射（channelConfigMap） |
| `probe_content_error.mjs` | 真实视频页注入真实 content-main/content.js（mock chrome），滚动评论区收集异常，验证 insertBefore 修复 |
| `probe_ai_mock.js` | AI 分析页渲染测试用的 mock chrome 接口 + 样例数据 |
| `test_ai_analyzer.mjs` | AI Analyzer v0.1 端到端测试：真实 B 站数据 + DeepSeek（key.txt），结果存 `scripts/output/` |
| `test_ai_agent.mjs` | AI 刷视频任务真实链路测试：推荐流 → 过滤 → DeepSeek 分析一个合格视频（结果存 `scripts/output/`） |
| `test_ai_task_lifecycle.mjs` | AI 刷视频任务生命周期测试（VM + stub，无 API 消耗）：分区/黑名单/数量限制 |

常用命令：

```bash
# 验证 B 站首页卡片识别（滚动 3 次）
node scripts/browser_probe.mjs --url "https://www.bilibili.com/" --scroll 3 --wait 8000 --eval-file "scripts/probe_feed_check.js"

# 端到端验证 feed 过滤器（观察/过滤模式 + 滚动）
node scripts/e2e_feed_test.mjs

# 验证学习空间页交互
node scripts/browser_probe.mjs --url "file:///E:/desktop/Trae/Bilibili插件/extension/learning/learning.html" --pre-inject-file "scripts/probe_learning_mock.js" --wait 3000 --eval-file "scripts/probe_learning_interact.js"

# AI 分析器端到端测试（真实 DeepSeek 调用，会消耗 API 额度）
node scripts/test_ai_analyzer.mjs BV1PwBuBtEZo 1 100

# AI 刷视频任务：真实链路（推荐流 + 分析 1 个合格视频，评论上限 20）
node scripts/test_ai_agent.mjs 20 20

# AI 刷视频任务：真实链路（知识分区 + 扫描模式，无字幕视频跳过）
node scripts/test_ai_agent.mjs 0 15 知识 --scan

# AI 刷视频任务：生命周期（无 API 消耗）
node scripts/test_ai_task_lifecycle.mjs

# 验证评论插件无未捕获错误（NotFoundError 等）
node scripts/probe_content_error.mjs BV1PwBuBtEZo

# 验证 AI 分析页渲染（mock）
node scripts/browser_probe.mjs --url "file:///E:/desktop/Trae/Bilibili插件/extension/ai/ai.html?bvid=BV1PwBuBtEZo" --pre-inject-file "scripts/probe_ai_mock.js" --wait 2500 --eval "document.querySelectorAll('.history-item').length"
```

说明：无头 Chrome 不支持 `--load-extension`，扩展本体需在真实 Chrome 中手动加载验证；以上工具用于验证页面 DOM 结构与脚本逻辑。

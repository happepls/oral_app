# Codex Instructions

> **⚠️ 本文件由 core-rules.md 自动同步生成**
>
> 请勿直接修改此文件！
> 修改请前往: `core-rules.md`
>
> 最后同步时间: 2026-12-01 15:56:25
> 同步脚本: `sync-core-rules.py`

---

## 会话启动（含 /clear 后的新会话）

- 本项目每次新会话默认执行“启动 ADHD 模式”和“Load my context from my project”，无需用户重复输入；在首个任务开始前完成以下初始化。
- 优先读取并应用可用的 `i-have-adhd` 技能；技能不可用时采用同等规则：先给具体行动、步骤不超过 5 项、说明完成数与当前步骤、耗时以分钟估计、结尾只给一个下一步。持续到用户明确要求停止 ADHD 模式或恢复正常模式。
- 从项目文件恢复上下文：读取 `core-rules.md`、`README.md` 和已存在的根目录 `intent.md`、`spec.md`、`plan.md`、`verification.md`、`release.md`、`maintenance.md`；检查 `git status --short`、当前分支和最近 5 条提交，再按当前任务读取相关 `docs/`，避免全库扫描。
- 首次回复简短说明 ADHD 模式状态、已加载的上下文与当前工作状态；区分历史工件记录和当前 Git 事实，缺失或过期信息明确标注。恢复只读取持久化内容，不声称找回已清空聊天，不因恢复而自动执行历史计划、覆盖活跃工件或推定审批。

## 工作原则

- 保护用户未提交改动；不擅自 reset、覆盖或删除。搜索优先 `rg`/`rg --files`，编辑用 `apply_patch`。
- 修改前定位真实调用链；修复后运行与风险匹配的测试/构建。密钥只放环境变量，禁止提交 `.env`。
- 前端开发先查 `figma_app_template/src/`：组件/页面参考 `app/`，Token 参考 `imports/design-tokens.json`，静态原型参考 `html_template/`。
- `AGENTS.md` 控制在 150 行以内；复杂专题写入 `docs/`，这里只保留不可违反的规则与索引。

## Docker 与发布

- Node 服务 Dockerfile 必须从宿主复制依赖，禁止镜像内 `npm install`/`npm ci`：
```dockerfile
COPY package.json ./
COPY node_modules ./node_modules
```
- 例外：`client/Dockerfile.prod` 多阶段构建必须保留 `npm ci --legacy-peer-deps`。
- 重建 Node 服务前确保 `services/<name>/node_modules` 存在；必要时先在宿主运行 `npm install`。
- `docker-compose.override.yml` 将 `./client/build` 挂载到 nginx，覆盖镜像 bundle。前端源码修改后必须运行 `cd client && npm run build`；改 nginx/Dockerfile 时再执行 `docker compose up -d --build client-app`。禁止删除 `client/build` 后不重建。
- 前端未生效时依次比较 host、容器、HTTP 返回的 `main.*.js` hash。
- Python `.py` 变更：`docker compose build <service>`；`requirements.txt`/Dockerfile 变更：加 `--no-cache`。ai-omni 源码紧急热补丁可 `docker cp` 后 restart。

## 常用命令

```bash
docker compose up -d --build
cd client && npm start
cd client && npm run build
cd client && npm test
source .venv/bin/activate && python test_client_scenario.py
python3 test_scenario_batch_and_daily_qa.py --scenario all --mock
curl http://localhost:3006/health
docker compose logs workflow-service
docker compose logs ai-omni-service | grep -i "proficiency\|task_completed"
```

- `/build`：构建并分析错误；`/lint`：eslint 自动修复；`/preview`：生成组件 props/用法/示例。
- PostgreSQL 快查：`docker compose exec postgres psql -U user -d oral_app -c "SELECT id, scenario_title, score, status FROM user_tasks ORDER BY created_at DESC LIMIT 5;"`

## 架构与端口

- React 19 + Bootstrap 前端；Nginx api-gateway；PostgreSQL（用户/目标/任务）、MongoDB（历史）、Redis（缓存/会话）。
- 路由：`/api/users/*`→user-service:3002；`/api/history/*`→history:3004；`/api/workflows/*`→workflow:3006；`/ws/ai`→ai-omni:8082；`/ws/comms`→comms:3001；`/api/conversation/*`→conversation:8083。
- 服务：user（认证/档案/目标）、comms（WS 转发）、ai-omni（DashScope 实时 AI）、workflow（纯逻辑评分/规划）、conversation（会话）、history（历史）、media（转码/COS）。
- `JWT_SECRET` 必须跨服务一致；Docker 内网请求可由 `internalAuthWithNetworkSkip` 跳过 JWT。

## 前端与认证

- `AuthContext.js` 使用 httpOnly `accessToken` cookie；cookie 模式 `token` 恒为 `null`，连接判断用 `user`。REST 必须带 credentials；WS upgrade 自动带 cookie，comms 依次读 query/header/cookie。
- Stripe `protect` 中间件必须兼容 Bearer + Cookie；订阅查询 soft-fail，不能因 401 全局跳登录。
- `Conversation.js` 管理 WS、音频队列、评分通知、任务完成和复盘。WS 参数 `scenario`/`voice`/`mode` 必须 `encodeURIComponent()`；comms 必须向 ai-omni 转发 `mode`。
- AI 消息状态：流式未完成→loading；文本完成但音频未到→loading；音频到达或历史 `audioPlayed=true`→default。
- i18n 使用 `react-i18next`，翻译在 `client/src/i18n/locales/*.json`；语言优先级 localStorage `ui_language`→navigator→zh。测试含 `useTranslation()` 页面时包 `I18nextProvider`。
- 默认浅色；`tailwind.config.js` 为 class dark mode，`client/public/index.html` 禁止硬编码 `class="dark"`。

## AI、音频与评分

- DashScope 按环境绑定地域：本地 Mac / Colima 使用北京端点和北京密钥；`guaji-1` 生产使用新加坡端点和同一新加坡工作空间的密钥。Audio、Omni 和 Recall TTS 均遵守此约定，模型回退也须留在本环境地域。生产 Audio 端点和验收步骤见 `docs/guaji-1-release.md`。

- 真人场景主链路只在积累 3–4 个完整“用户回答 + AI 回复”轮次后调用 Qwen `/proficiency-scoring/batch-evaluate`；第 3 轮证据不足延至第 4 轮，`recall`、`daily_qa`、`tour`、`magic_repetition` 禁止进入评分。
- 窗口质量到 delta 的映射由服务端执行并硬限制为 `0–3`，单次进度增长不得超过 33%；普通问候、离题、重复、错误窗口不得产生正向 delta，Qwen 失败返回 pending 且禁止规则 fallback 加分。
- 真人场景子任务累计 `score >= 9` 即自动完成并切换，不再要求末轮 satisfactory 或手动确认；原 99% 状态重连后也须恢复完成。由 user-service 校验持久化分数与 `scoring_generation` 后写入 completed，前端只在成功事件后显示 100%。主动重置仍须事务归零并提升代次，旧代次完成请求必须失效并触发重连。
- 教学回复必须完全使用 `target_language`；魔法口令 `急急如律令`（允许中文标点）取消当前回复并推进任务。
- 场景生成 `/generate-scenarios`、TTS `/tts` 均在 `ai-omni-service/app/main.py`；api-gateway 是纯 Nginx，`server.js` 为死代码。
- Marker 重合成：剥离 `[TASK_*]` 后用 qwen3-tts-flash；COS 上传前必须 `_wav_extract_pcm()` 去 WAV 头，禁止用 `_trim_wav_onset()`。
- 所有外部 TTS URL 经 `_validated_urlopen()`，仅允许 http(s) 及 `_ALLOWED_TTS_HOSTS`。
- Qwen3.5 Omni Realtime 合法 voice 仅 `Tina`（默认）、`Serena`、`Evan`、`Arda`。

## 进度更新防回归

- 评分状态是完整契约：`task_id/id`、`score`、`interaction_count`、`scoring_generation` 必须贯穿 SQL、API、AI 上下文、REST 恢复与 WS 事件；检查真实调用链所有投影/重建分支，不能只补首个入口。字段缺失不能默认为合法代际 0；禁止移除 stale 校验、把旧窗口改成新代际或补分掩盖错误。
- 提示词刷新只能修改独立的嵌套上下文副本；`dict.copy()` / 对象展开只隔离第一层，禁止经共享 `active_goal/current_task` 引用覆盖权威评分状态。测试必须经过真实 prompt 刷新后再评分，不能绕过中间步骤直接测试 accumulator。
- 第一方目标/进度恢复统一使用 `/api/v1/goals/active` 的完整数据库快照，禁止拼接两个限额分页列表推断当前任务。任务优先匹配同场景有效 ID；复制目标遗留旧 ID 时回退到当前目标内的场景+任务文本，禁止跨目标匹配或泄漏身份。
- 排查 0% 先关联用户给出的 URL/场景、北京时间、任务和实际部署版本，再对照数据库、workflow 结果、REST/WS 与页面。`evaluation_status=completed` 只表示评分窗口结束，不等于任务完成；区分合法零分、pending、stale 与“已写入正分但前端丢弃”，禁止仅凭 health/RUNNING/合并成功宣告修复。
- 回归必须使用非零代际（例如 3），覆盖上下文读取→多次提示词刷新→完整窗口→落库→REST 恢复/WS 更新→页面进度，以及重置、重连、迟到旧消息和超过 100 条任务。只用 generation=0 或手工构造字段齐全的前端 mock，会掩盖真实接口遗漏；新契约上线先验证 backend，再发布 client。
- 恢复路径只允许一个业务 WebSocket；替换前关闭旧连接并使旧回调失效，清理重试计时器，票据失败也必须进入有界重试。重置部分成功只重试未完成阶段，禁止重复提升代际；浏览器测试计数排除开发服务器 HMR 连接，但业务连接期望必须为 1。
- Discovery 场景入口只等待权威目标快照；每日 AI 问答、历史和统计独立加载/失败，禁止以一个 `Promise.allSettled` 阻塞整页。用持续 pending 的辅助请求验证主内容可用，不能只测立即成功或失败。
- 证据、反例与回归入口见 `docs/plans/2026-09-24-dashboard-scoring-snapshot.md`；早期上下文遗漏与浅拷贝反例见同目录 `2026-09-24-scene-reset-connection-progress-diagnostic.md`、`2026-09-24-scoring-prompt-context.md`。

## 学习模式关键契约

- Magic repetition 两阶段：`magic_pass_first` reading→memory；`magic_pass` memory→下一任务/scene theater。自动 COS 音频用 `autoQueue=true`；用户重播先 stop；stop 必须重置 `nextStartTimeRef=0`。收到 `magic_pass` 反向扫描删除 Response A，禁止用 suppress flag。
- phase 状态按 `${user_id}:${scenario}` 隔离。`MAGIC_SENTENCE` 提示要求方括号，前后端正则兼容 `[]`/`<>`。
- Recall：URL `mode=recall`，前后端均从 `magic_repetition` 初始化；comms 必须转发 mode；转入 scene theater 后返回 `/discovery`。
- Daily QA Pro 门控、Redis pool 迁移、re-answer/change-question 端点详见 `docs/test-cases-design-integration.md` 与 ai-omni 测试。
- GoalSetting 为 5 步向导；Onboarding 仅昵称/性别/母语。GoalSetting 支持自定义目标与 4 个合法 voice。
- Discovery 100% 时显示每目标一次的成就弹窗和新目标 CTA。

## Onboarding Tour

- 首次 GoalSetting→Discovery 启动 6 步 tour：today-tasks、recall-streak、stats、scenario-card、mic、cc-mode；支持前后、跳过及跨页返回。
- 完成状态 localStorage + 后端双层持久化；Conversation `mode=tour` 为静态 demo，禁止 WS/fetch/AI。
- 实现：`TourContext.js`、`Spotlight.jsx`、`useAnchorRect.js`；规格见 `docs/superpowers/specs/2026-06-03-onboarding-tour-design.md` 和 `plans/2026-06-04-onboarding-tour-v2.md`。

## Stripe、限额与安全

- Stripe 使用官方 SDK + Checkout Sessions；生产 Zeabur 使用 live keys、live webhook secret、`STRIPE_ALLOWED_ORIGINS=https://guajiguaji.top`。Webhook 必须 raw body 且在 `express.json()` 前注册；不要混用测试/生产对象。
- 生产 webhook URL：`/api/stripe/webhook`；Cloudflare 必须对此路径 WAF Skip，并检查 Bot Fight Mode。完整部署验证见 `docs/test-cases-design-integration.md` §11–12。
- 每日对话轮次由后端 Redis 原子计数强制，前端只负责展示；仅真人场景计数，tour/recall/daily_qa 不计。详细契约与 Lua fallback 见对应服务代码/测试。
- Secret scanning：提交前运行 `gitleaks git --staged --verbose --config .gitleaks.toml`；新开发者安装 `.githooks/pre-commit`。误报只加精确 allowlist。
- 高风险改动（auth、payment、admin、数据导出）必须专项测试；数据库备份 cron 为退订 Zeabur Dev 前阻断项。

## Agent 协作与文档索引

- 多 Agent 仅用于可并行、文件边界清晰的任务；先明确 owner，禁止多人编辑同一文件；主 Agent 负责合并、测试与结论。
- AI-native 变更遵循根目录单活跃 `intent.md`→`spec.md`→`plan.md`→`verification.md`→`release.md`→`maintenance.md`；计划执行和发布必须人工批准，禁止伪造审批、命令、结果或生产证据。
- 并发需求与告警进入 GitHub Issues 队列，不得覆盖活跃工件；Agent 只能推进到 PR，禁止自动合并、直推 `master` 或绕过 required checks。完整流程、恢复、审计和控制带见 `docs/ai-sdlc.md`。
- Figma/响应式与 Zeabur 生产验证：`docs/test-cases-design-integration.md`。
- Zeabur 部署：`docs/zeabur-backend-deploy-plan.md`、`docs/zeabur-panel-steps.md`、`docs/zeabur-backend-deploy-checklist.md`。
- E2E 遗留：`docs/E2E_problems_list.md`、`docs/TODO.md`；场景契约测试：`test_scenario_batch_and_daily_qa.py`。
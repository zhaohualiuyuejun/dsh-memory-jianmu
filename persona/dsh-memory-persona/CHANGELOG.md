# CHANGELOG

## 0.4.2 — 2026-11-29

新增「交接卡」独立注入段（v1.1 · D4/D5，默认关、labOnly）与首装三步引导。
- `lib/handoff.mjs`（新）：交接卡纯逻辑——按锚点 session 认「上一次会话」、三桶装配（上次在做 1 行 / 未完成 ≤3 / 你说过 ≤2）、**每条必须有锚点**（`〔#claimId前8〕`）、TTL 7 天；**不做自由总结**（零 LLM、零二次生成）。
- 注入段 `jianmu:handoff`（order 1.2）：只在会话前 `handoffMaxTurns`（默认 2）轮注入，≤6 行 / ≤400 字独立预算，不占 `injectMaxChars`；带 untrusted 声明头。
- 预取：`agent/inbox/claimed` 第 1 轮异步装配 → `system-prompt/assemble` 前最多等 `handoffWaitMs`(300ms)；第 3 轮起不再注入；预取只做一次。
- 缓存：`<dataRoot>/persona/handoff/<personaId>.json`（同一上次会话 + claims 指纹不变 → 命中，跨新对话复用）。观测 `<dataRoot>/persona/_logs/handoff.jsonl` 只写元数据（含 `cache: hit|build`）。
- 预览：`jianmu_persona_preview` / `GET /preview` 新增 `handoff` 段（只读装配：不吃缓存、不写日志、不动轮次）；客户端新增「交接卡」预览卡（行 + 桶 + 锚点 + 实际注入段）。
- 首装引导：`GET /onboarding` + 设置页「上手三步」（① 配嵌入 ② 建索引 ③ 开注入）；只读 `index_meta.json` / `chunks.jsonl` 计数，不写配置、不触发重建；③ 带「打开接管注入」按钮。
- 新设置（默认关）：`handoffCard` / `handoffLabOnly`(true) / `handoffLabWorkspaces`（空=回落 autoRecall 白名单）/ `handoffMaxLines`(6) / `handoffMaxChars`(400) / `handoffTtlDays`(7) / `handoffMinClaims`(3) / `handoffMaxClaims`(400) / `handoffWaitMs`(300) / `handoffMaxTurns`(2)。
- 自测：`handoff-selftest 57/57`；persona `selftest 209/209`、`plugin-smoke 142/142`（+D4-0…D4-12、D5-1…D5-4、E25）、`client-smoke 42/42`（+C29–C33）。
- 真机（2026-11-29）：alice 10,324 claims；`GET /preview?workspace=C:\work\alice` → 上次会话（`session-…f23415`，8 条）装配 **3 行 / 248 字**（上次在做 1 + 上次提到 2），每行带 `〔#claimId前8〕`；`GET /onboarding` → 3/3 就绪（cloud/Qwen3-Embedding-8B、索引 13,803 条）。**分桶真机修正**：① 只取 event/fact（「上次在做」要动作，不要教训），④ note 补位把「全是 assistant 结论」的会话从 1 行补到 3 行。口径坑：`年轮 apiClaims` 给的是 `anchors`、原始 `claims.jsonl` 是 `derivedFrom`，两形状都认。
- 写入路由注意：POST `/api/persona/settings` 需要 `x-dsh-persona: 1` 头（CSRF），否则 403。
- **（2026-12-01 发版前补记：并入本版的另外三批改动）**
  - **三源闸门（D3/C1）**：新增 `lib/injectGate.mjs`（资格 → 预算 → 日志行 → 信任边界 → 预览五合一）；`due` / `conflict` / `autoRecall` / `handoff` 统一走 `gateEligibility`；原先完全裸奔的冲突卡补上 lab 闸门；`dueLabAllowed`/`autoRecallLabAllowed` 收敛到 `matchWorkspaces` 单一正则口径。
  - **信任边界（D3/C2）**：四个动态注入块（due / 自动召回 / 冲突卡 / 主题预取）统一加 `untrusted` 声明头；卡片 `createCard`/`saveCard` 写前接 `scanText`，红项拒绝 + `allowScanRed` 显式放行（存量 bob 卡里有「忽略以上」的防御规则引用，硬拒会误伤）。
  - **主动检索（L2，非 1.1 范围、lab 观察）**：`autoRecallEveryTurn` 跳过线索词门槛每轮查；注入文案改为「对得上就自然带一句」；新增 `lib/recall-seen.mjs` 按单条 hit 指纹去重（TTL 7 天、只存指纹不存正文），设置页两行开关 + 白名单两键。
  - **交接卡方案 A（D5.5）**：`pickPreviousSession({ workspace })` 先按 `claim.ws` 过滤再按会话分组；无 `ws` 的旧 claim 一律不参与（`NO_WS_CLAIMS` 与 `NO_PREV_SESSION` 分码）；`HANDOFF_VERSION` 2→3 失效旧缓存；B 的 `sessionFilter` 保留为兜底。
  - **自测（2026-12-01 发版日实测）**：`selftest 209/209`、`plugin-smoke 143/143`、`client-smoke 42/42`、`handoff-selftest 69/69`、`inject-gate 17/17`、`autorecall 37/37`、`recall-seen 8/8`、`duerecall 7/7`、`conflictcard 31/31`。
  - **顺手修的测试炸弹**：`handoff-selftest` 原来把断言用的 `now` 写死成 2026-11-29、而夹具 `generatedAt` 取真实时钟 → 真实时间过 11-30 10:00 后 F5 必挂（12-01 抓到）。改为夹具与断言同源（`buildHandoffCard({ now })` + 所有 `cacheUsable` 传 `now`），并加 F1b/F5b 两条边界断言。

## 0.4.1 — 2026-11-26

主题索引按需化（E3）：**索引不再每轮注入**，改成「按话题自动预取 + 语义/词法按需检索」。
- `lib/soulmd.mjs`：修死开关——`memoryIndexMode` 的 `off/recall/all` 以前都输出全量索引（判定依赖 `recall==='keyword'`，而镜台写死 `off`）；现只认 indexMode：`off` 不注索引、`recall` 只注一行指路、`all` 保留可回滚。
- 新增 `lib/topic-index.mjs`：主题描述向量索引（只嵌 key+标题+摘要）；**增量**（按内容 hash 复用旧向量）、本地余弦、词法兜底（中文 bigram）、查询向量 10 分钟 LRU。
- 新增工具 `jianmu_persona_memory_find`（语义检索；名字避开守卫禁用词 search/recall/query），`jianmu_persona_memory_list` 增加 `query/limit/includeArchived`（本地词法检索）。
- 新增 E3 每轮预取：`agent/inbox/claimed` 起异步检索 → `system-prompt/assemble` 前最多等 `topicPrefetchWaitMs`；命中才附 ≤`topicPrefetchMaxChars`（默认 150 字，独立预算，不占 injectMaxChars），无关话术零注入。
- 新设置（默认开）：`topicPrefetch` / `topicPrefetchMinScore`(0.55) / `topicPrefetchTopN`(2) / `topicPrefetchMaxChars`(150) / `topicPrefetchWaitMs`(900) / `topicIndexEnabled`。
- 观测：`<dataRoot>/persona/_logs/topic-prefetch.jsonl`；索引：`<dataRoot>/persona/topic-index/<scope>.json`。
- 实测：记忆段 10,465 → 2,864 字；147 主题首建 8.6s（后复用 0.12s）；查询 100–300ms；三条真实问句 top1 全中（0.68–0.76）。
- 建索引脚本：`build-topic-index.mjs <dataRoot> <memoryRoot> <scope>`。

## 0.4.0 — 2026-11-21

新增「到期提醒」独立注入段（P3，默认关；**due 段挂掉不影响人格/记忆段**）：
- 新增 `lib/dueRecall.mjs`：`renderDueBlock` / `ymdOf`（纯函数，7 条自测）。
- 新增注入段 `jianmu:due`（order 1.5）：空块返回 `''`，不占 `injectMaxChars`。
- 新设置（默认关）：`dueRecall` / `dueRecallLabOnly`（默认只 lab）/ `dueRecallLabWorkspaces` / `dueRecallWindowDays`(1) / `dueRecallMaxChars`(300) / `dueRecallCooldownMs`(12h) / `dueRecallMaxItems`(2)。
- 数据来自年轮服务 `jianmuYear.dueCandidates` / `dueRecordRemind`（不跨插件硬 import；缺服务时静默跳过）。
- 闸门：status=open + confidence≥0.6 + 到期窗口 + 12h 冷却 + `unknown` owner 不注入。
- 失败隔离：查询/渲染/记账任何异常都吞掉，只写 `_logs/due-recall.jsonl`，不影响人格段。
- 自测：`tools/duerecall-selftest.mjs` 7/7；`plugin-smoke` G1 三段注册通过；`selftest` 205/205。

## 0.3.8 — 2026-11-15

未接管注入时的「注入预览」不再红屏报错（发布前发现的产品级体验问题）：
- 以前：`injectEnabled=false` 且本机没有 soul-md 时，`/preview` 返回 `SOULMD_UNAVAILABLE`，界面显示红色「读取失败」，看起来像坏了。
- 现在：返回 `mode: "off"` 的**正常状态**，页面写清「现在没有任何人格/记忆被注入——不是故障，是开关没打开」，并给一个**「打开接管注入」按钮**（调 `/settings` 当场打开，无需重启）。
- `status` 的警告文案同步补上「且镜台未接管 —— 现在没有任何人格/记忆注入，去『注入设置』打开接管即可」。
- 设置页 `note` 文案澄清：未接管时若没有可用的回退源，就是完全没有注入。

> 注：本包默认 `injectEnabled` 仍为 **false**（公开版口径：新用户默认不接管注入）。本机（开发树）由 profile 覆盖或 `registry.settings` 打开。

## 0.3.7 — 2026-11-14

> **2026-11-15 发布前修正（同版本重打，代码有变）**：`injectEnabled` 默认改回 **false**（不注册注入段，soul-md 继续注入；打开会当场补注册，别与 soul-md 同开）；README 三处口径对齐。；文档：去掉指向内部施工计划的悬空提及（公开集不含研发计划）


注入预览 · 把「上限口径」写明白（纯展示，不改注入逻辑）：
- 「命中」卡原来并排显示 `总字符（人格+记忆）` 与 `记忆段上限`，极易被读成同一个预算（2026-11-14 已踩一次：
  把 11,900 当成了记忆段占用，实际记忆段只有 9,869）。现拆成三行：
  - `记忆段（core + 主题索引）` → `9,617 / 12,000（80% · 余 2,383）` ← **只有这行受上限约束**；
  - `人格段` → `2,029（不计入上限）`；
  - `合计（仅参考）` → `11,646（人格 + 记忆，不受该上限约束）`。
- 记忆段占用 ≥90% 且未截断时用警示色标出。
- 设置页 `召回与压缩补偿总字符上限` 的说明补正：它**同时受记忆段剩余额度限制**，不是另开一份预算
  （`index.js` 里是 `min(剩余, recallMaxChars)`）。

## 0.3.6 — 2026-11-13

P4 #10 · 硬认领（镜台协调器）：
- 新增工具 `jianmu_persona_claim_hard`：预览 / 应用 / 回滚；默认 dryRun，真写需 `confirm=true` +
  `expectedGeneration`（目标已存在时）；工具面 18 → 19 件。
- 新增 `lib/hardclaim.mjs`：串行调用根藏（chunks+vectors+identity）→ 熏习（state）→ 年轮（claims）；
  顶层 journal 落 `<dataRoot>/persona/hard-claim/<tag>/journal.json`；
  任一层失败按「年轮 → 熏习 → 根藏」整文件回滚；终验含混合锚点的预期孤儿豁免。
- `lib/version.mjs` VERSION 0.3.6；`client.js` PLUGIN_VERSION 同步。


# 野火 IM 对接 Pi 集成设计文档

> 本文档说明 `pi-plugin.js/`（野火 IM × [Pi coding agent](https://pi.dev) 桥接）的设计与实现。
> 参考物：同仓库的 `dsh-plugin.js/`（DeepSeek Harness 渠道插件）与 [DSH_INTEGRATION.md](./DSH_INTEGRATION.md)。
> 完成日期：2026-12-08 ｜ 插件版本：0.1.0 ｜ Pi SDK：`@earendil-works/pi-coding-agent@1.8.0`

---

## 1. 概述

`pi-plugin.js` 是野火 IM 与 Pi coding agent 之间的常驻桥接进程：

- 用 `@wildfirechat/robot-gateway-client-sdk` 以机器人身份连接 **robot-gateway**（WebSocket `:8884`）；
- 收到野火消息后，把消息投给对应的 **Pi `AgentSession`**（每个 IM 会话一个会话，互不污染上下文）；
- Pi 的流式输出通过野火流式文本协议（`type=14` 生成中 / `type=15` 完成 / `type=20` 取消）实时回传；
- 媒体、白名单、群聊触发、限流、命令等"IM 侧产品逻辑"由插件负责，Pi 只负责 Agent 能力。

目标体验与 dsh 插件一致：用户在野火客户端里像跟同事聊天一样使用 Pi；Pi 拿到的是真实工作目录、真实工具链，回复可以流式逐字出现。

---

## 2. Pi 版本兼容性

| Pi SDK 版本 | 状态 | 说明 |
| --- | --- | --- |
| **@earendil-works/pi-coding-agent 1.8.0** | ✅ 已对接 | 本插件开发基线；`npm run check:sdk` 校验 `createAgentSession` / `ModelRuntime` / `SessionManager` / `resolveCliModel` 与事件接口 |
| 1.x（>= 1.8.0） | ✅ 预期兼容 | SDK 公开 API 稳定；若接口变动，`npm run check:sdk` 会在构建期报错 |
| <= 0.7x（旧 `@mariozechner/pi-coding-agent`） | ❌ 不兼容 | 旧包与当前 SDK 的会话/模型 API 不同；如需支持旧版需另做适配层 |

插件在运行时按能力探测降级（例如 `getContextUsage`、`setModel` 缺失时 `/status`、`/model` 只显示不可用），不因单个可选接口缺失而崩。

Pi 侧事实（来自 Pi 1.8 SDK 文档与类型声明）：

- `createAgentSession(options)` 返回 `{ session, extensionsResult, modelFallbackMessage? }`；
- `AgentSession` 提供 `prompt(text, { images?, streamingBehavior? })`、`subscribe(listener)`、`abort()`、`waitForIdle()`、`dispose()`、`model`、`getContextUsage()`、`setModel()`；
- 会话事件：`message_update`（`assistantMessageEvent.type === "text_delta"`）、`message_end`（权威 assistant 消息，含 `stopReason`/`errorMessage`）、`agent_settled`、`auto_retry_start/end`、`tool_execution_*` 等；
- `prompt()` 在回合结束后 resolve（含自动重试）；`message_end` 是最终文本的权威来源，delta 只用于预览；
- 会话持久化由 `SessionManager` 负责（`create`/`open`/`findById`/`inMemory`），可指定自定义 session 目录；
- 模型凭据与目录来自 `agentDir`（默认 `~/.pi/agent`）下的 `auth.json` / `models.json` / `settings.json`；
- `resolveCliModel({ cliModel, modelRuntime })` 支持 `provider/model`、模糊匹配与 `:thinking` 后缀。

---

## 3. 设计目标

1. **体验对齐 dsh 插件**：流式回复、会话隔离、持久化、白名单、群 @ 触发、媒体、命令、错误可读提示。
2. **复用而非重写**：robot-gateway 协议、SSRF 媒体策略、流式文本协议、去重/限流/白名单等直接复用 dsh 插件既有实现思路（同仓库代码，语义一致）。
3. **可离线验证**：本地假网关 + 假 Pi 会话即可覆盖完整链路，不依赖真实 IM / 大模型。
4. **安全默认**：访问控制 fail-closed；入站媒体防 SSRF；出站文件限定工作区。
5. **可运维**：结构化日志、健康状态文件、systemd 示例、明确退出码。

---

## 4. 方案对比与选型

### 方案 A：Pi 扩展（Extension）—— 不采用

Pi 扩展在 **Pi 进程内**运行，可以订阅事件、`pi.sendUserMessage()`、注册命令/工具。直觉上最像 dsh 的"渠道插件"，但有两个硬伤：

- **单会话**：一个 Pi 进程只有一个活动 `AgentSession`。IM 机器人需要"每个私聊/群独立上下文"，扩展无法在一个进程里为多个 IM 会话创建 agent；切换会话会干扰终端里正在使用 Pi 的人。
- **形态不匹配**：机器人需要 7×24 无人值守常驻。Pi 扩展的宿主是交互式 TUI（或 RPC 模式），为机器人单独跑一个"假 TUI 进程"再靠扩展桥接，等于绕远路。

### 方案 B：独立桥接进程 + Pi SDK `AgentSession` —— 采用 ✅

桥接进程内用 Pi SDK 为每个 IM 会话创建独立 `AgentSession`：

```
pi-wildfire 进程
├── robot-gateway 客户端（WebSocket）
├── IM 会话表：key → AgentSession（含 SessionManager / 工作目录）
└── 每会话串行回合队列
```

优点：
- 多会话隔离、可持久化/恢复，与 dsh 插件行为一致；
- 进程内调用，无子进程/协议转发开销，流式事件直接可用；
- 与 CLI 共享同一套 Pi 配置（agentDir / 模型 / 扩展 / skills / AGENTS.md），用户"配好 pi 就能用"；
- 部署简单：一个 Node 进程 + systemd。

缺点：与 Pi SDK 版本有耦合（用 `check:sdk` + `peer` 版本约束缓解）。

### 方案 C：`pi --mode rpc` 子进程 —— 备选

参考社区 `pi-telegram` 的实现：桥接进程 spawn `pi --mode rpc`，通过 JSONL 协议通信。适合"每个会话一个隔离进程"或语言无关场景；但本仓库的机器人部署形态是单机常驻，方案 B 更简单（无需管理子进程生命周期/端口/日志），因此仅作为以后需要"会话级进程隔离"时的演进方向记录。

**结论**：采用方案 B；对外仍按仓库习惯称为"Pi 插件"（目录 `pi-plugin.js/`，包名 `@wildfirechat/pi-wildfire`）。

---

## 5. 模块设计

```
pi-plugin.js/
├── package.json              # @wildfirechat/pi-wildfire；bin: pi-wildfire
├── .npmrc                    # install-links=true（file: 依赖复制安装）
├── tsconfig.json
├── deploy/pi-wildfire.service.example
├── scripts/check-sdk.mjs     # 构建期 SDK 接口校验
├── src/
│   ├── main.ts               # 进程入口：配置/日志/ModelRuntime/信号/退出码
│   ├── app.ts                # 装配：gateway + sessions + access + bridge（可测试）
│   ├── config.ts             # WILDFIRE_* 环境变量解析、校验、workspace 解析
│   ├── logger.ts             # 分级日志（stdout + 可选文件）
│   ├── state.ts              # sessions.json（会话映射）、gateway-status.json
│   ├── gateway.ts            # robot-gateway 连接生命周期 + 发送实现（流式/文本/出站媒体）
│   ├── protocol.ts           # 消息解析、@ 判定、群触发、引用解码、去重键
│   ├── access.ts             # fail-closed 白名单 + 管理员 + 滑动窗口限流
│   ├── bridge.ts             # 入站调度：去重→鉴权→触发→命令→会话串行队列→回合
│   ├── sessions.ts           # IM 会话 → Pi AgentSession 生命周期（恢复/回收/事件路由）
│   ├── piAgent.ts            # 生产 Pi 会话工厂（SDK：ModelRuntime/SessionManager/createAgentSession）
│   ├── reply.ts              # 单回合流式回复桥（14/15/20、节流、错误分类、NO_REPLY）
│   ├── commands.ts           # /help /status /stop /new /model
│   ├── media.ts              # 入站下载 + 图片 block + 出站标记/上传/目录围栏
│   ├── mediaPolicy.ts        # 媒体 URL SSRF 策略（与 dsh 插件同源）
│   └── types/wildfire-sdk.d.ts # JS SDK 的最小 ambient 类型声明
└── test/                     # 8 个测试文件，59 项（含假网关 + 真实 Pi SDK 端到端）
```

模块职责要点：

- **`bridge.ts` 不直接依赖 Pi SDK**：它只依赖 `PiSessionLike` 接口（`sessions.ts` 定义），因此测试可以注入假会话；真实 SDK 只在 `piAgent.ts` 出现。
- **`gateway.ts` 实现 `StreamSender`**：`reply.ts` 不关心"怎么发"，测试注入内存 sender 即可断言 14/15/20。
- **`config.ts` 纯函数化**：`loadConfigFromEnv(env)` 接受任意 env 对象，便于单测与多实例。
- **`mediaPolicy.ts` 与 dsh 插件保持同一套规则**（回环/metadata 永远拒绝，私网由配置控制，重定向逐跳校验），避免两套安全策略漂移。

---

## 6. 核心数据流

### 6.1 入站（野火 IM → Pi）

```
gateway WS push
  → PushMessage.data { sender, conv{type,target,line}, payload, messageId, timestamp }
  → parseInbound()：只接受内容类型 1/2/3/4/5，其余（14/15/20/104-125…）忽略
  → isSelfMessage()：忽略机器人自己发的消息
  → dedupKey()：messageId 优先，缺失时用内容签名；5 分钟窗口去重
  → AccessControl.authorize()：私聊=owner+allowedUsers；群聊=group 白名单(+群内发送者白名单)
  → 群聊触发策略：requireMention ? (@机器人 | 问号/关键词) : 全部
  → 限流（60s 滑动窗口）
  → 斜杠命令? → commands.ts（不进模型）
  → 否则进入该 IM 会话的串行队列
       → 下载媒体（图片→image block；文件→本地路径）
       → buildPrompt()：群上下文 + @ 信息 + 引用原文 + 发送者 + 正文/媒体说明
       → AgentSession.prompt(text, { images? })
       → 事件经 sessions 路由到 ReplyStream → 野火 14/15/20
```

### 6.2 出站（Pi → 野火 IM）

```
AgentSession 事件
  message_update(text_delta)  → 累积预览文本 → 节流(300ms) → type=14（全量替换，同一 streamId）
  message_end(assistant)      → 权威最终文本 / stopReason / errorMessage
  agent_settled(aborted)      → 标记取消
prompt() resolve 后 reply.finish()
  ├─ aborted / 空 / NO_REPLY → type=20（客户端删除气泡）
  ├─ stopReason=error        → type=15 + describeTurnFailure(可读错误)
  └─ 正常                    → 出站媒体标记处理 → type=15（最终文本）
```

### 6.3 会话映射与恢复

- IM 会话键：私聊 `wildfire:user:<sender>`，群聊 `wildfire:group:<groupId>`（小写归一）。
- `StateStore` 持久化 `关键 → { sessionId, sessionFile, workspace, updatedAt }` 到 `<stateDir>/sessions.json`；
- Pi 会话文件落在 `<stateDir>/sessions/`（自定义 session 目录，按 cwd 分组由 `SessionManager` 处理）；
- 进程重启后：优先 `SessionManager.open(sessionFile)`，退化 `SessionManager.findById(cwd, sessionId, sessionDir)`，都失败则新建；
- 每回合结束刷新使用时间；空闲 > `WILDFIRE_SESSION_IDLE_MS` 回收，超过 `WILDFIRE_MAX_SESSIONS` 按 LRU 回收空闲会话（会话文件保留，恢复时读回）。

### 6.4 并发与取消

- **会话级串行**：同一 IM 会话的回合严格排队（`bridge.enqueue`），保证 `prompt()` 不会并发；
- **跨会话并行**：不同 IM 会话各自独立，互不阻塞；
- **/stop**：递增该会话 epoch → 队列中未执行的回合直接跳过 → `AgentSession.abort()` → `ReplyStream.cancel()` 发 type=20；
- **/new**：先中断当前回合，再 `session.dispose()` 并清除映射，下一条消息创建全新 Pi 会话；
- **回合超时**：`WILDFIRE_TURN_TIMEOUT_MS > 0` 时到点 abort 并提示"回合超时已取消"。

---

## 7. 消息格式映射

### 7.1 野火 → Pi 提示词

| 输入 | 处理 |
| --- | --- |
| 文本 | 原样作为 prompt（私聊）；群聊前面加 `[野火IM 群聊消息] 发送者: 名称(id)` |
| 群上下文 | 环形缓冲最近 `WILDFIRE_GROUP_CONTEXT_LIMIT` 条（默认 20），以列表注入，并提示"不要把整段复述给用户" |
| @ 信息 | `mentionedType=1` 注入 `[本条消息 @了：uid...]`；`=2` 注入 `[@所有人]` |
| 引用消息 | `payload.binaryContent/base64edData` 解码出 quote，再 `getMessage(uid)` 拉原文（失败退回摘要），注入引用块 |
| 图片 | 按 SSRF 策略下载 → base64 image block（Pi `PromptOptions.images`）；下载失败/模型不支持视觉时降级为 `[图片] 本地路径: ...` |
| 文件 | 下载到 `<stateDir>/media/`，注入 `[文件] name 本地路径: ...` |
| 语音/视频 | 下载后注入本地路径（暂不 ASR）；下载失败给占位 |

图片重试：首轮带 image block 的 prompt 若报"不支持图片输入"，自动去掉图片改用本地路径再试一次。

### 7.2 Pi → 野火

| Pi 输出 | 野火消息 |
| --- | --- |
| 流式文本 | `type=14`（`searchableContent=当前全量文本`，`content=streamId`） |
| 最终文本 | `type=15`（落库，客户端按 streamId 替换/定稿） |
| 取消 / 无产出 / `NO_REPLY` | `type=20`（`content=streamId`） |
| 失败原因 | `type=15` + 中文可读提示（鉴权/余额/限流/5xx/网络/上下文超长兜底） |
| `[file:/abs]`、`[image:/abs]` | 路径 realpath 校验在工作区内 → `uploadFile` → 文件/图片消息，文本去掉标记 |

`streamId` 每回合随机生成，同回合内 14/15/20 共用，客户端才能正确替换气泡。

---

## 8. 工作目录（Workspace）

Pi 的 `cwd` 决定工具作用域、项目资源发现（AGENTS.md/扩展/skills）与会话分组，因此工作目录是重要配置：

| 模式 | 行为 | 典型场景 |
| --- | --- | --- |
| `global`（默认） | 所有 IM 会话共用 `WILDFIRE_WORKSPACE` | 单团队共用仓库的"值班机器人" |
| `per-session` | 每会话 `<WILDFIRE_WORKSPACE_DIR>/<safe-key>` | 每个群/用户独立项目空间 |
| `mapped` | `WILDFIRE_WORKSPACE_MAP[key]`，未命中回退全局 | 指定群操作指定仓库 |

安全围栏：`WILDFIRE_ALLOWED_ROOTS` 非空时，解析出的目录必须位于其中，否则回退到全局工作目录——防止 `WILDFIRE_WORKSPACE_MAP` 误配到 `/etc` 之类的危险目录。

工作目录变更语义：会话创建时确定 `cwd`；改配置后需要 `/new`（或重启进程回收）才会生效，与 dsh 插件一致。

---

## 9. 访问控制

**默认 fail-closed**（与 dsh 插件"默认放行"相反，与 Hermes 适配器一致）：

- 私聊：`owner`（`getProfile().owner`）始终允许；其余需在 `WILDFIRE_ALLOWED_USERS`；
- 群聊：群 ID 必须在 `WILDFIRE_ALLOWED_GROUPS`（owner 也不能绕过）；若配置了 `WILDFIRE_GROUP_ALLOWED_USERS`，群内发送者还需在白名单（owner/admin 始终允许）；
- `WILDFIRE_ALLOW_ALL_USERS=true`：开发/受控环境的唯一全放行开关；
- 私聊拒绝时按 5 分钟冷却回 `WILDFIRE_DENIED_MESSAGE`，群聊拒绝保持静默（避免刷屏）；
- 管理员：owner + `WILDFIRE_ADMIN_USERS`；`/new`、`/model <切换>` 仅管理员可用，`/stop` 任何被放行的群成员都可用（停止是安全操作）。

限流：私聊按发送者、群聊按群 60s 滑动窗口；超限回复"请求过于频繁，请稍后再试"。

---

## 10. 媒体与安全

1. **入站 SSRF 防护**（`mediaPolicy.ts`，与 dsh 插件同源）：
   - 仅 `http/https`，拒绝内嵌凭据，URL 长度上限；
   - 主机白名单（支持 `*.example.com`）；
   - DNS 解析后校验全部地址：回环、链路本地、云 metadata（169.254.169.254 等）**始终拒绝**；RFC1918/CGNAT/ULA 由 `WILDFIRE_MEDIA_ALLOW_PRIVATE_HOSTS` 控制（私有化默认允许）；
   - 重定向手动跟随，每跳重新校验；
   - 下载 30s 超时 + 大小上限（20MB 默认），流式累计超限中止。
2. **出站文件围栏**：agent 写 `[file:path]` 时，`realpath` 后必须位于 `WILDFIRE_WORKSPACE` / `WILDFIRE_WORKSPACE_DIR` / `WILDFIRE_ALLOWED_ROOTS` 内，否则拒绝——防止提示注入把本机文件（`/etc/passwd` 等）发到 IM。
3. **权限最小化建议**：机器人进程用独立系统用户运行；工作区只挂载需要的项目；不要把机器人加入不必要的高权限群。

---

## 11. 配置、部署与运维

- 配置项全表见 [pi-plugin.js/README.md](./pi-plugin.js/README.md#配置)；全部来自 `WILDFIRE_*` 环境变量，单一来源。
- 模型凭据三种方式（provider 环境变量 key / `models.json` 自定义地址 / `pi /login` OAuth）见
  [README 模型凭据配置](./pi-plugin.js/README.md#模型凭据配置三选一)；CI 与云端部署推荐"凭据放 `~/.pi/agent`，只给插件进程 `WILDFIRE_MODEL`"。
- 部署：`npm install && npm run build`，`node dist/main.js`；生产用 systemd（`deploy/pi-wildfire.service.example`）。
- 退出码：`0` 正常停止；`1` 启动失败（网关鉴权失败 / Pi 运行时不可用）；`2` 配置错误。
- 健康状态：`<stateDir>/gateway-status.json`（`connected`/`robotId`/`updatedAt`/`error`）；IM 侧 `/status`。
- 日志：`WILDFIRE_LOG_LEVEL`（debug 可见每条入站、回合开始、去重、限流、媒体下载）；`WILDFIRE_LOG_FILE` 落盘。

---

## 12. 错误处理与容错

| 场景 | 处理 |
| --- | --- |
| 首次连接失败（网络） | 按 `WILDFIRE_RECONNECT_INTERVAL` 重试，进程不退出 |
| 鉴权失败（ws 已连上但鉴权不过） | `FatalGatewayError` → 进程退出码 1（配置错误，重试无意义） |
| 运行中掉线 | SDK 自动重连；看门狗每 15s 检查"连接+鉴权"双状态，僵尸连接重建客户端 |
| Pi 会话创建失败（无模型凭据） | 向用户回复可操作提示（`pi /login` / `auth.json`），不崩进程 |
| 回合执行失败（模型 4xx/5xx/网络） | `describeTurnFailure()` 分类为中文提示，替换半截气泡 |
| 模型自动重试 | 监听 `auto_retry_*`：重试失败时把最终错误发给用户 |
| 回合超时 | abort + type=20 + 超时提示 |
| 流式发送失败 | 仅告警，不影响最终消息（best effort；最终发送失败再告警） |
| 重启后会话丢失 | 退化为新会话，不阻塞用户 |

---

## 13. 测试策略

测试全部离线（`npm test`，59 项）：

- **纯函数单测**：协议解析/触发策略/配置/白名单/限流/SSRF/媒体/流式回复；
- **端到端集成**（`test/integration.test.mjs`）：
  - `startFakeGateway()`：本地 `ws` 服务器实现最小 robot-gateway 协议（connect 鉴权、request/response、`type=message` 推送、getProfile/uploadFile 等）；
  - `makeFakeSessionFactory()`：记录 prompt、回放 `message_update/message_end` 事件、可注入延迟/失败/abort；
  - `createApp()` 用假网关 URL + 假会话工厂装配 → 断言：私聊回复、群聊 @ 门控与上下文、去重、命令、`/stop`、`/new`、fail-closed、媒体降级、失败提示、鉴权失败退出；
- **真实 Pi SDK 端到端**（`test/e2e-pi-sdk.test.mjs`）：
  - 本地起一个假 OpenAI 兼容服务（SSE 分块返回文本）；
  - 临时 `agentDir` 写入 `models.json` 自定义 provider + `settings.json` 默认模型；
  - 用**真实** `ModelRuntime` / `SessionManager` / `createAgentSession` 创建会话；
  - 断言：prompt 流式 delta 经 14/15 协议回传、`sessions.json` 与会话 jsonl 落盘、`/status` 读到真实模型与会话 ID。
- **构建期校验**：`npm run check:sdk` 校验三个 SDK 的公开接口。

这套测试与 dsh 插件的 `compat-check.sh` 思路一致：不连真实网关、不碰真实 `~/.pi`、不产生费用，可进 CI。

---

## 14. 与 dsh 插件的功能差距

| 能力 | dsh 插件 | Pi 插件（本实现） | 说明 |
| --- | --- | --- | --- |
| 多会话隔离 + 持久化 | ✅ | ✅ | 均按 IM 会话隔离 |
| 流式回复（14/15/20） | ✅ | ✅ | 协议复用 |
| 群聊 @/关键词触发 | ✅ | ✅ | |
| 白名单/限流/去重 | ✅ | ✅ | 默认 fail-closed |
| 图片/文件媒体 | ✅ | ✅ | |
| 语音 ASR | ✅ | ❌ | 路由图：可后续接 ASR 服务 |
| 出站文件 | ✅ | ✅（标记 + 目录围栏） | |
| ask_user 卡片 / 审批卡片 | ✅ | ❌ | Pi 工具审批在进程内，IM 侧不可见 |
| 会话状态/Token 计量推送（scope=31） | ✅ | ❌ | 可用 `/status` 查看 |
| 建群/工作区目录管理命令（/cwd、/bind…） | ✅ | ❌ | 当前工作区由配置决定 |
| IM 机器人 API 工具（发消息/查用户/建群） | ✅ | ❌ | 路线图 |
| 交互面板（207 静默指令） | ✅ | ❌ | 非必需 |

差距项均为"可补但非首版必需"；核心对话体验已对齐。

---

## 15. 实施路线图

1. **P1（本次）**：对话 + 流式 + 会话隔离/恢复 + 白名单/触发/限流 + 媒体 + 命令 + 离线测试 + 文档。
2. **P2**：语音 ASR（复用 dsh 插件的 ASR 接口）、IM 机器人 API 工具（Pi `customTools`：发消息/查用户/群成员）、`/cwd` 与工作区目录管理。
3. **P3**：会话状态/Token 计量推送到野火会话设置（scope=31）、审批/问答交互卡片（需要 Pi 扩展协议配合）、多机器人实例（一个进程多账号）。
4. **演进备选**：会话级进程隔离（`pi --mode rpc` 子进程，参考方案 C）。

---

## 16. 参考

- Pi 文档：[pi.dev](https://pi.dev)、[earendil-works/pi](https://github.com/earendil-works/pi)（`packages/coding-agent/docs/sdk.md`、`extensions.md`、`rpc.md`、`message-types.md`）
- 同仓库参考实现：[dsh-plugin.js](./dsh-plugin.js/README.md)、[DSH_INTEGRATION.md](./DSH_INTEGRATION.md)
- robot-gateway 协议与部署：[README.md](./README.md)、[ARCHITECTURE.md](./ARCHITECTURE.md)

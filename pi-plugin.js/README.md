# 野火 IM × Pi 机器人桥接

把 [Pi coding agent](https://pi.dev)（`@earendil-works/pi-coding-agent`，pi.dev / earendil-works/pi）接入野火 IM：用户通过野火客户端与机器人对话，消息进入 Pi 会话执行，Agent 的流式回复实时回传野火 IM。

> 依赖 [robot-gateway](https://github.com/wildfirechat/robot-gateway)（`:8884` WebSocket）。请先部署网关，并在野火 IM 中创建机器人（可用 BotFather 自助创建）。
> 设计文档：[PI_INTEGRATION.md](../PI_INTEGRATION.md)

---

## 功能

- **双向消息桥接**：私聊 / 群聊（@ 机器人或关键词触发）→ Pi 会话 → 回复到原会话。
- **会话隔离**：每个私聊用户、每个群拥有独立的 Pi `AgentSession` 与独立工作目录；会话文件持久化，进程重启后可恢复上下文。
- **流式回复**：复用野火流式文本协议（`type=14/15/20`，按 streamId 全量替换气泡），非"发完再回"。
- **群聊上下文**：机器人未被 @ 的群消息会进入环形缓冲，触发回合时注入最近 N 条作为上下文（Pi 本身不知道 IM 群历史）。
- **媒体**：
  - 入站图片 → 以 Pi image block 交给多模态模型；模型不支持图片时自动降级为本地路径提示（agent 用文件工具读取）。
  - 入站文件/语音/视频 → 下载到本地，把路径交给 agent（语音不做 ASR，见"限制"）。
  - 出站文件：agent 回复里写 `[file:/abs/path]` / `[image:/abs/path]`，路径位于工作区内才允许上传，防止提示注入外泄本地文件。
- **访问控制（fail-closed）**：默认只允许机器人 owner 私聊、群聊必须显式白名单；群内可再限制发送者白名单。支持 `WILDFIRE_ALLOW_ALL_USERS=true` 开发模式。
- **限流**：私聊按发送者、群聊按群的 60s 滑动窗口限流。
- **命令**：`/help`、`/status`、`/stop`、`/new`、`/model`（命令不进模型，不烧 token）。
- **自动重连 + 看门狗**：SDK 重连之外，额外处理"TCP 还活着但鉴权丢失"的僵尸连接。
- **可观测**：结构化日志 + `<stateDir>/gateway-status.json` 健康状态文件 + `/status` 命令。
- **离线自测**：`npm test` 用本地假网关 + 假 Pi 会话跑完整链路，不碰真实 IM / 大模型。

## 和 dsh 插件的关系

本插件**参考 `dsh-plugin.js`（DeepSeek Harness 渠道插件）实现**，复用同一套：
- robot-gateway 客户端 SDK 与推拉协议；
- 白名单/群触发/限流/去重/媒体 SSRF 策略；
- 野火流式文本协议（14/15/20）与 NO_REPLY 约定；
- "IM 会话 ↔ Agent 会话"隔离 + 持久化恢复的思路。

差异：Pi 的扩展（extension）是**进程内单会话**模型，无法像 DSH 那样在一个进程里为每个 IM 会话创建 agent。因此 Pi 侧采用 **Pi SDK（`createAgentSession`）独立常驻进程**，每个 IM 会话一个 `AgentSession`。详见 [PI_INTEGRATION.md](../PI_INTEGRATION.md#方案对比与选型)。

## 架构

```
┌──────────────┐   WebSocket(:8884)   ┌──────────────┐   HTTP/RobotService   ┌────────────┐
│ 本插件进程    │ ◀──robot-gateway──▶ │ robot-gateway │ ◀───────────────────▶ │  野火 IM    │
│ pi-wildfire  │   机器人协议          │ (:8884/:8885) │                       │            │
│  ┌─────────┐ │                      └──────────────┘                       └────────────┘
│  │ 每个会话 │ │
│  │ 一个 Pi  │ │   Pi SDK（进程内）→ LLM provider（Pi 的模型/凭据配置）
│  │ Agent   │ │
│  └─────────┘ │
└──────────────┘
```

## 前提

1. 已部署 **robot-gateway**（默认 `ws://<gateway>:8884/robot/gateway`）；使用野火云端网关时形如 `wss://gateway.wildfirechat.net/robot/gateway`。
2. 野火 IM 中已创建机器人，拿到 `robotId` / `robotSecret`；机器人回调指向网关（`/robot/recvmsg`）。
3. 已准备 **Pi 1.8+** 运行环境（桥接进程自带 Pi SDK，**不需要**全局 CLI 也能运行；CLI 仅用于配置/调试）。
   **模型凭据**按下一节三种方式之一配置即可，不强制 `pi /login`。
4. Node.js ≥ 20。

## 模型凭据配置（三选一）

Pi 的凭据优先级：`运行时 --api-key` > `auth.json` > `models.json` 的 `apiKey` > provider 环境变量。
桥接进程使用 `WILDFIRE_AGENT_DIR`（默认 `~/.pi/agent`）下的 `auth.json` / `models.json` / `settings.json`，
与全局 `pi` CLI 共用同一份配置，因此"在 CLI 里能对话"通常意味着"插件里也能对话"。

### 方式一：只配环境变量 key（最简单，无需登录）

适用于 Pi 内置 provider（Anthropic / OpenAI / DeepSeek / Gemini / OpenRouter / Moonshot / Groq / xAI 等）：

```bash
export DEEPSEEK_API_KEY=sk-xxxx                 # 以 DeepSeek 为例；变量名见 Pi providers 文档
export WILDFIRE_MODEL=deepseek/deepseek-v4-pro  # 建议显式指定模型
node dist/main.js
```

> 环境变量必须存在于**插件进程**：systemd 写在 `EnvironmentFile`，macOS/launchd 写在 plist 的
> `EnvironmentVariables`；只在登录 shell 里 `export` 对已启动的服务无效。

### 方式二：自定义大模型地址（OpenAI 兼容端点，含 vLLM / Ollama / LM Studio / SGLang / 代理网关）

`~/.pi/agent/models.json`（`WILDFIRE_AGENT_DIR` 下）：

```json
{
  "providers": {
    "my-llm": {
      "baseUrl": "http://10.0.0.5:8000/v1",
      "api": "openai-completions",
      "apiKey": "$MY_LLM_API_KEY",
      "models": [
        { "id": "my-model", "name": "My Model", "input": ["text"],
          "contextWindow": 32000, "maxTokens": 4096 }
      ]
    }
  }
}
```

然后 `WILDFIRE_MODEL=my-llm/my-model`。只把内置 provider 换成代理地址时，只写 `baseUrl` 即可
（保留内置模型与认证方式）：

```json
{ "providers": { "anthropic": { "baseUrl": "https://proxy.example.com/v1" } } }
```

### 方式三：`pi /login`（OAuth / 订阅类 provider）

Claude Pro/Max、GitHub Copilot 等没有 API key、只能走 OAuth 的 provider 用这种方式：登录后凭据写入
`~/.pi/agent/auth.json`，插件复用同一 `WILDFIRE_AGENT_DIR` 自动读取。也可以手工维护 `auth.json`：

```json
{ "anthropic": { "type": "api_key", "key": "!security find-generic-password -ws 'anthropic'" } }
```

### 设置默认模型 & 验证

`~/.pi/agent/settings.json`：

```json
{ "defaultProvider": "deepseek", "defaultModel": "deepseek-v4-pro" }
```

```bash
pi --list-models | grep -i deepseek   # 确认模型在可用列表
pi -p "只回复 OK"                      # 用真实模型验证凭据可用
```

插件侧对应配置：`WILDFIRE_MODEL=provider/model`（如 `deepseek/deepseek-v4-pro`）；
`WILDFIRE_MODEL` 写错会在**启动时**直接失败（退出码 1），不会等第一条消息才报错。

## 安装与构建

```bash
cd robot-gateway/pi-plugin.js

# 依赖：client.js 是仓库内 JS 版网关客户端 SDK（file: 依赖）
npm install          # .npmrc 里 install-links=true：把 client.js 复制进 node_modules
npm run build        # tsc → dist/
npm test             # 离线自测（假网关 + 假 Pi 会话）
npm run check:sdk    # 校验三个 SDK 的公开接口是否齐全
```

> 安装形态：本插件按**仓库源码**安装/部署（与 `dsh-plugin.js` 一致）。`@wildfirechat/robot-gateway-client-sdk`
> 是 `file:../client.js` 本地依赖，直接 `npm publish` 会让使用方无法解析；如需发布到 npm，
> 请把该依赖换成已发布的 client SDK 版本。
>
> 为什么 `.npmrc` 需要 `install-links=true`：`@wildfirechat/robot-gateway-client-sdk` 是 `file:../client.js`
> 软链时 Node 会按真实路径解析其依赖（`@wildfirechat/server-sdk`），在 client.js 目录下找不到；
> 复制安装后依赖解析走本插件的 `node_modules`，与 npm 发布包行为一致。

## 配置

所有配置来自环境变量（`WILDFIRE_*`），建议写入 `~/.config/pi-wildfire/env` 或 systemd `EnvironmentFile`。

### 必填

| 变量 | 说明 |
| --- | --- |
| `WILDFIRE_ROBOT_ID` | 野火机器人 ID |
| `WILDFIRE_ROBOT_SECRET` | 野火机器人密钥 |
| `WILDFIRE_GATEWAY_URL` | 网关地址，默认 `ws://127.0.0.1:8884/robot/gateway` |

### Pi 运行环境

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `WILDFIRE_AGENT_DIR` | `~/.pi/agent` | Pi 配置目录（auth.json / models.json / settings.json / 扩展 / skills 都从这里读） |
| `WILDFIRE_MODEL` | Pi 默认模型 | 覆盖模型，支持 `provider/model`、模糊匹配，可带 `:thinking`，如 `anthropic/claude-sonnet-4-5:high` |
| `WILDFIRE_THINKING_LEVEL` | Pi 默认 | `off/minimal/low/medium/high/xhigh/max` |
| `WILDFIRE_TOOLS` | Pi 默认 | 工具 allowlist（逗号分隔），如 `read,bash,edit,write` |
| `WILDFIRE_NO_TOOLS` | 空 | `all`（全部禁用）或 `builtin`（只禁内置工具，保留扩展工具） |
| `WILDFIRE_EXCLUDE_TOOLS` | 空 | 工具 denylist（逗号分隔） |
| `WILDFIRE_STATE_DIR` | `~/.pi/wildfire` | 插件状态目录（会话文件、会话映射、媒体缓存、状态文件） |

### 工作目录

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `WILDFIRE_WORKSPACE_MODE` | `global` | `global`（所有会话共用一个目录）/ `per-session`（每会话独立目录）/ `mapped`（按会话键映射） |
| `WILDFIRE_WORKSPACE` | 当前目录 | 全局工作目录（也是 mapped 的回退） |
| `WILDFIRE_WORKSPACE_DIR` | `<stateDir>/workspaces` | per-session 模式的父目录 |
| `WILDFIRE_WORKSPACE_MAP` | `{}` | mapped 模式映射，JSON：`{"wildfire:group:g1":"/data/ws/g1"}` |
| `WILDFIRE_ALLOWED_ROOTS` | 空 | 安全围栏：解析出的工作目录必须位于这些根目录内，否则回退到全局目录（逗号分隔） |

### 群聊触发

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `WILDFIRE_REQUIRE_MENTION` | `true` | 群聊是否必须 @ 机器人才回复；`false` 表示回复所有群消息（慎用） |
| `WILDFIRE_GROUP_KEYWORD_TRIGGERS` | `false` | 允许"以问号/帮助关键词结尾"的消息在不 @ 时也触发 |
| `WILDFIRE_HELP_KEYWORDS` | `帮,请,分析,总结,怎么,如何` | 关键词触发列表（仅上一个开关为 true 时生效） |
| `WILDFIRE_GROUP_CONTEXT_LIMIT` | `20` | 触发时注入的群聊最近消息条数（0 关闭） |

### 访问控制

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `WILDFIRE_ALLOWED_USERS` | 空 | 允许私聊的用户 ID（逗号分隔）；**空 = 除 owner 外不允许私聊** |
| `WILDFIRE_ALLOWED_GROUPS` | 空 | 允许机器人响应的群 ID（逗号分隔）；**空 = 不在任何群响应（owner 也不行）** |
| `WILDFIRE_GROUP_ALLOWED_USERS` | 空 | 白名单群内的发送者白名单；空 = 群内任意成员可触发（owner/admin 始终允许） |
| `WILDFIRE_ADMIN_USERS` | 空 | 管理员（可用 `/new`、`/model` 切换等；owner 自动是管理员） |
| `WILDFIRE_ALLOW_ALL_USERS` | `false` | 开发模式：放行所有私聊与群聊，**不要在生产开启** |
| `WILDFIRE_DENIED_MESSAGE` | `不允许使用` | 私聊被拒绝时的提示（群聊静默） |
| `WILDFIRE_RATE_LIMIT_PER_MINUTE` | `20` | 每发送者每分钟消息数，0 关闭 |
| `WILDFIRE_GROUP_RATE_LIMIT_PER_MINUTE` | `60` | 每群每分钟消息数，0 关闭 |

### 回复与会话

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `WILDFIRE_STREAM_THROTTLE_MS` | `300` | 流式气泡刷新节流（50–10000） |
| `WILDFIRE_INITIAL_PLACEHOLDER` | `…` | 回合开始时先发的占位文本 |
| `WILDFIRE_NO_REPLY_TOKEN` | `NO_REPLY` | 回复该 token 表示"不回复"，插件发送 type=20 取消气泡 |
| `WILDFIRE_TURN_TIMEOUT_MS` | `0` | 单回合超时（ms），0 = 不超时；超时会 abort 并提示用户 |
| `WILDFIRE_SESSION_IDLE_MS` | `86400000` | 会话空闲回收时间（24h，最小 60s） |
| `WILDFIRE_MAX_SESSIONS` | `20` | 同时缓存的 Pi 会话上限（超过时回收最久未用的空闲会话） |

### 媒体

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `WILDFIRE_MEDIA_ALLOWED_HOSTS` | 空 | 入站媒体主机白名单（支持 `*.example.com`），空 = 不限主机 |
| `WILDFIRE_MEDIA_ALLOW_PRIVATE_HOSTS` | `true` | 是否允许媒体 URL 解析到 RFC1918/CGNAT/ULA（私有化部署需要） |
| `WILDFIRE_MEDIA_MAX_REDIRECTS` | `3` | 媒体下载最多跟随重定向次数（每跳重新校验） |
| `WILDFIRE_MEDIA_MAX_BYTES` | `20971520` | 下载大小上限（20MB） |
| `WILDFIRE_MEDIA_DOWNLOAD_DIR` | `<stateDir>/media` | 媒体下载目录 |
| `WILDFIRE_MEDIA_OUTBOUND_ENABLED` | `true` | 是否允许 `[file:path]` / `[image:path]` 出站媒体 |

### 网关 / 日志 / 状态

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `WILDFIRE_RECONNECT_INTERVAL` | `5000` | 重连间隔（ms） |
| `WILDFIRE_REQUEST_TIMEOUT` | `30` | 网关请求超时（秒） |
| `WILDFIRE_HEARTBEAT_INTERVAL` | `60000` | 心跳间隔（ms） |
| `WILDFIRE_GATEWAY_PLATFORM` | 自动探测 | 机器人上报的野火平台号（Linux=7/macOS=4/Windows=3），一般不用配 |
| `WILDFIRE_LOG_LEVEL` | `info` | `debug/info/warn/error` |
| `WILDFIRE_LOG_FILE` | 空 | 日志文件路径（空 = 只输出到 stdout） |
| `WILDFIRE_STATUS_FILE` | `<stateDir>/gateway-status.json` | 健康状态文件路径 |

### 示例

**自建网关 + Anthropic**：

```bash
export WILDFIRE_GATEWAY_URL=ws://10.0.0.20:8884/robot/gateway
export WILDFIRE_ROBOT_ID=pibot
export WILDFIRE_ROBOT_SECRET='your-secret'
export WILDFIRE_WORKSPACE=/data/pi-workspace
export WILDFIRE_ALLOWED_USERS=alice,bob
export WILDFIRE_ALLOWED_GROUPS=group_dev
export WILDFIRE_ADMIN_USERS=alice
export WILDFIRE_MODEL=anthropic/claude-sonnet-4-5
export WILDFIRE_LOG_FILE=~/.pi/wildfire/pi-wildfire.log
node dist/main.js
```

**野火云端网关 + DeepSeek**（凭据放在 `~/.pi/agent`，插件进程只需 `WILDFIRE_MODEL`）：

```bash
export WILDFIRE_GATEWAY_URL=wss://gateway.wildfirechat.net/robot/gateway
export WILDFIRE_ROBOT_ID=robot_xxxxxxxx_xxxxxx
export WILDFIRE_ROBOT_SECRET='your-secret'
export WILDFIRE_AGENT_DIR=$HOME/.pi/agent
export WILDFIRE_MODEL=deepseek/deepseek-v4-pro
export WILDFIRE_WORKSPACE=$HOME/pi-workspace
export WILDFIRE_ALLOWED_USERS=<ownerUserId>          # owner 自动允许，这里可留空
export WILDFIRE_STATE_DIR=$HOME/.pi/wildfire
export WILDFIRE_LOG_FILE=$HOME/.pi/wildfire/pi-wildfire.log
node dist/main.js
```

> 后台运行（macOS/Linux 通用）：
> ```bash
> nohup bash -c 'set -a; . ~/.pi/wildfire/env; exec node '$(pwd)'/dist/main.js' \
>   >> ~/.pi/wildfire/pi-wildfire.stdout.log 2>&1 &
> ```
> 注意 `WILDFIRE_LOG_FILE` 不要再重定向到同一个文件，否则日志会重复。

## 启动 / 部署

### 前台调试

```bash
node dist/main.js
# 或
npm start
```

启动日志出现以下内容即成功：

```
[wildfire] connected as <robotId> (ws://...)
[wildfire] robot profile: name=... owner=...
[wildfire] pi bridge started: {...}
[wildfire] ready: ...
```

### systemd（推荐 7×24）

`deploy/pi-wildfire.service.example`：

```ini
[Unit]
Description=Wildfire IM x Pi bridge
After=network-online.target

[Service]
Type=simple
User=pi
WorkingDirectory=/opt/pi-wildfire
EnvironmentFile=/etc/pi-wildfire/env
ExecStart=/usr/bin/node /opt/pi-wildfire/dist/main.js
Restart=on-failure
RestartSec=10
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

```bash
sudo mkdir -p /etc/pi-wildfire
sudo install -m 600 /dev/null /etc/pi-wildfire/env   # 按上面的配置表写入
sudo cp deploy/pi-wildfire.service.example /etc/systemd/system/pi-wildfire.service
sudo systemctl daemon-reload
sudo systemctl enable --now pi-wildfire
journalctl -u pi-wildfire -f
```

退出码：`0` 正常停止、`1` 启动失败（网关鉴权失败 / Pi 运行时不可用）、`2` 配置错误。

### 健康检查

```bash
cat ~/.pi/wildfire/gateway-status.json
# {"updatedAt":..., "connected":true, "robotId":"pibot", "gatewayUrl":"ws://..."}
```

也可以在 IM 里发 `/status` 看会话/Pi 状态。

### 上线验证清单

| # | 操作 | 预期 |
| --- | --- | --- |
| 1 | 启动进程，看日志 | `connected as <robotId>`、`robot profile: name=... owner=...`、`pi bridge started`、`ready` |
| 2 | `cat ~/.pi/wildfire/gateway-status.json` | `"connected": true` |
| 3 | IM 私聊机器人发「你好」 | 气泡先出现占位/流式文本，随后定稿为 Pi 的回复 |
| 4 | IM 发 `/status` | 显示模型、工作目录、Pi 会话 ID、上下文占用 |
| 5 | 把机器人拉进群并 @ 它（需先把群 ID 加入 `WILDFIRE_ALLOWED_GROUPS`） | 群内回复；未 @ 时不响应 |
| 6 | 重启进程后再发消息（可选） | 同一会话上下文仍在（会话文件恢复） |
| 7 | IM 发 `/new` 再发消息（可选） | 上下文清空，新建 Pi 会话 |

## IM 侧命令

| 命令 | 权限 | 说明 |
| --- | --- | --- |
| `/help` | 被放行用户 | 帮助 |
| `/status` | 被放行用户 | 会话键、工作目录、模型、Pi 会话 ID、上下文占用、排队数 |
| `/stop` | 被放行用户 | 中断当前回合（abort） |
| `/new` | owner / 管理员 | 清空上下文，开新 Pi 会话 |
| `/model` | 被放行用户（查看）/ 管理员（切换） | `/model` 当前；`/model list` 列表；`/model provider/model` 切换 |

斜杠命令优先于普通对话，群聊里也不需要 @。

## 测试

```bash
cd pi-plugin.js
npm test              # build + 59 项测试（含真实 Pi SDK 的假 LLM 端到端）
npm run check:sdk
```

- `test/protocol.test.mjs`：消息解析、@ 判定、群触发、引用解码、去重键、mention 剥离。
- `test/config.test.mjs`：默认值、非法配置报错、工作目录三种模式、安全围栏、secret 脱敏。
- `test/access.test.mjs`：fail-closed 白名单矩阵、管理员判定、限流窗口。
- `test/media-policy.test.mjs`：SSRF 策略（scheme/凭据/回环/metadata/私网/重定向逐跳校验）。
- `test/media.test.mjs`：媒体下载、图片 block、超限、非图片路径提示、出站标记与目录围栏。
- `test/reply.test.mjs`：流式节流、14/15/20 协议、NO_REPLY、错误分类、出站媒体。
- `test/integration.test.mjs`：**本地假网关 + 假 Pi 会话**跑完整链路（鉴权、私聊/群聊、@ 触发、去重、命令、/stop、/new、白名单、媒体降级、失败提示）。
- `test/e2e-pi-sdk.test.mjs`：**真实 Pi SDK + 本地假 OpenAI 兼容服务**跑端到端（自定义 provider、prompt 流式事件、会话文件落盘、/status），验证 Pi SDK 用法与版本兼容。

## 排障

| 症状 | 排查 |
| --- | --- |
| 启动即退出，日志 `机器人鉴权失败` | `WILDFIRE_ROBOT_ID/SECRET` 与 IM 中机器人信息是否一致；网关地址是否对；机器人回调是否指向网关 |
| 启动即退出，日志 `WILDFIRE_MODEL "xxx" 无法解析` | 模型名写错或该模型没有可用凭据：`pi --list-models` 确认 `provider/model`；或先不设 `WILDFIRE_MODEL` 用 Pi 默认模型 |
| 日志 `无法初始化 Pi 运行时` / 回复"无法创建 Pi 会话" | 凭据未配置：`pi /login`、`~/.pi/agent/auth.json`，或给插件进程设置 provider 环境变量；确认 `WILDFIRE_AGENT_DIR` 指向正确的 Pi 配置目录 |
| 日志 `pi model fallback` | 恢复旧会话时原模型不可用，Pi 已回退到当前默认模型；检查凭据/模型名，或 `/new` 开新会话 |
| `/model list` 为空 / "没有已配置凭据的可用模型" | 凭据没进到**插件进程**：环境变量只在 shell 里 export、或 `WILDFIRE_AGENT_DIR` 指错 |
| 日志每行重复两次 | `WILDFIRE_LOG_FILE` 与 stdout 重定向到了同一个文件；分开写（stdout 到 `.stdout.log`）或只保留一种 |
| 模型报"上下文超长" | `/new` 开新会话；或调大模型/开自动压缩（Pi 自带 compaction） |
| 群里 @ 了没反应 | 群 ID 是否在 `WILDFIRE_ALLOWED_GROUPS`；机器人是否在群里；@ 是否真的选中机器人（`mentionedType/mentionedTarget`）；日志 `group message ignored (not mentioned)` 或 `blocked by access control ... key=wildfire:group:<id>` |
| 私聊没反应 | 发送者是否在 `WILDFIRE_ALLOWED_USERS` 或是否为 owner；`WILDFIRE_ALLOW_ALL_USERS` 仅开发用 |
| 收不到/看不到图片 | 模型是否支持图片（`pi --list-models` 的 images 列）；不支持时插件会自动降级为本地路径；再检查媒体 URL 白名单/私网策略、`WILDFIRE_MEDIA_MAX_BYTES` |
| 流式气泡不更新 | 客户端是否支持 14/15 流式协议；`WILDFIRE_STREAM_THROTTLE_MS` 是否过大 |
| 重启后上下文丢失 | 检查 `WILDFIRE_STATE_DIR/sessions.json` 与 `sessions/` 是否存在、是否可写 |
| 服务反复重启 | 看退出码：`2` = 配置错误（不会自动重启）、`1` = 鉴权失败/Pi 运行时不可用；查 `pi-wildfire.log` |

## 限制与路线图

- 语音消息暂不接 ASR（收到语音只给占位/路径提示）；接入方式可参考 dsh 插件的 ASR 配置。
- 不提供 IM 机器人 API 工具（发消息/查用户/建群等）；目前只做"对话 + 回复媒体"。
- 不支持 DSH 那样的交互卡片（ask_user / 审批流）；Pi 的工具审批在服务端进程内，IM 侧不可见。
- 出站媒体仅支持 `[file:path]` / `[image:path]` 标记，且限制在工作区内。
- 群聊上下文只注入最近 N 条（内存环形缓冲），不做完整群历史落盘。

## 许可证

MIT。与 robot-gateway 仓库其他插件一致。

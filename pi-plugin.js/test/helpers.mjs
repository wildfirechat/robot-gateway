/**
 * 测试辅助：假 robot-gateway（WebSocket）、假 Pi 会话工厂、临时目录、等待工具。
 * 不依赖真实野火服务与真实大模型，可离线跑完整链路。
 */

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { loadConfigFromEnv } from "../dist/config.js";
import { createNullLogger } from "../dist/logger.js";

export async function makeTempDir(prefix = "run-") {
  const base = path.join(process.cwd(), ".test-tmp");
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(path.join(base, prefix));
  return {
    dir,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

export function waitFor(predicate, { timeoutMs = 5000, intervalMs = 20, label = "condition" } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      let value;
      try {
        value = predicate();
      } catch (err) {
        clearInterval(timer);
        reject(err);
        return;
      }
      if (value) {
        clearInterval(timer);
        resolve(value);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`timed out waiting for ${label}`));
      }
    }, intervalMs);
    timer.unref?.();
  });
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 假网关：实现 robot-gateway 的最小协议子集（connect 鉴权 + request/response + 消息推送）。
 */
export async function startFakeGateway(options = {}) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(wss, "listening");
  const port = wss.address().port;

  const state = {
    sockets: new Set(),
    sent: [],
    requests: [],
    authFailed: options.authFailed === true,
    owner: options.owner ?? "owner-1",
    robotName: options.robotName ?? "PiBot",
    profile: options.profile ?? null,
  };

  wss.on("connection", (ws) => {
    state.sockets.add(ws);
    ws.on("close", () => state.sockets.delete(ws));
    ws.on("message", (raw) => {
      let json;
      try {
        json = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (json.type === "connect") {
        if (state.authFailed) {
          ws.send(JSON.stringify({ type: "connect", code: 401, msg: "auth failed" }));
        } else {
          ws.send(JSON.stringify({ type: "connect", code: 0, msg: "success" }));
        }
        return;
      }
      if (!json.requestId) return;
      const method = json.method;
      state.requests.push({ method, params: json.params });
      const reply = (result) => {
        ws.send(
          JSON.stringify({
            requestId: json.requestId,
            code: 0,
            msg: "success",
            result: { code: 0, msg: "success", result },
          })
        );
      };
      switch (method) {
        case "getProfile":
          reply(
            state.profile ?? {
              owner: state.owner,
              displayName: state.robotName,
              name: state.robotName,
              userId: options.robotId ?? "robot-1",
            }
          );
          break;
        case "sendMessage":
          // client SDK 的 invoke('sendMessage', [robotId, conversation, payload])
          state.sent.push(json.params[2]);
          reply({ messageUid: String(state.sent.length) });
          break;
        case "getUserInfo":
          reply({ userId: json.params[0], displayName: `User-${json.params[0]}` });
          break;
        case "getMessage":
          reply({ payload: { type: 1, searchableContent: "被引用的原文" } });
          break;
        case "uploadFile":
          reply(`http://127.0.0.1/media/${json.params[1] ?? "file"}`);
          break;
        default:
          reply({});
          break;
      }
    });
  });

  return {
    url: `ws://127.0.0.1:${port}/robot/gateway`,
    port,
    state,
    /** 推送一条 inbound 消息给所有已连接机器人。 */
    push(data) {
      const frame = JSON.stringify({ type: "message", data });
      for (const socket of state.sockets) socket.send(frame);
    },
    async close() {
      for (const socket of state.sockets) {
        try {
          socket.terminate();
        } catch {
          /* ignore */
        }
      }
      await new Promise((resolve) => wss.close(resolve));
    },
  };
}

/**
 * 假 Pi 会话工厂：记录 prompt 调用，按 delta 回放 message_update/message_end 事件。
 */
export function makeFakeSessionFactory(options = {}) {
  const sessions = [];
  const factoryCalls = [];
  const factory = async (args) => {
    factoryCalls.push(args);
    if (options.createError) throw options.createError;
    let listener;
    const deltas = options.deltas ?? ["你好", "，我是 Pi"];
    const session = {
      key: args.key,
      workspace: args.workspace,
      aborted: false,
      disposed: false,
      prompts: [],
      listener: () => listener,
      async prompt(text, promptOptions) {
        session.prompts.push({ text, options: promptOptions });
        if (options.onPrompt) {
          await options.onPrompt(session, text, promptOptions);
          return;
        }
        for (const delta of deltas) {
          listener?.({
            type: "message_update",
            message: { role: "assistant" },
            assistantMessageEvent: { type: "text_delta", delta },
          });
        }
        listener?.({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: deltas.join("") }],
            stopReason: "stop",
          },
        });
      },
      subscribe(fn) {
        listener = fn;
        return () => {
          listener = undefined;
        };
      },
      async abort() {
        session.aborted = true;
        options.onAbort?.(session);
      },
      dispose() {
        session.disposed = true;
      },
      model: { provider: "fake", id: "fake-model" },
      modelRuntime: {
        getAvailable: async () => [{ provider: "fake", id: "fake-model" }],
      },
      sessionManager: {
        getSessionId: () => args.sessionId ?? "fake-session-id",
        getSessionFile: () => args.sessionFile ?? undefined,
      },
      getContextUsage: () => ({ tokens: 10, contextWindow: 1000 }),
    };
    sessions.push(session);
    return session;
  };
  return { factory, sessions, factoryCalls };
}

/** 用假网关 + 假 Pi 会话装配一个可测试的 app。 */
export async function createTestApp(overrides = {}) {
  const temp = await makeTempDir();
  const gateway = await startFakeGateway(overrides.gateway);
  const env = {
    WILDFIRE_GATEWAY_URL: gateway.url,
    WILDFIRE_ROBOT_ID: "robot-1",
    WILDFIRE_ROBOT_SECRET: "secret",
    WILDFIRE_STATE_DIR: path.join(temp.dir, "state"),
    WILDFIRE_WORKSPACE: path.join(temp.dir, "workspace"),
    WILDFIRE_WORKSPACE_DIR: path.join(temp.dir, "workspaces"),
    WILDFIRE_ALLOW_ALL_USERS: "true",
    WILDFIRE_LOG_LEVEL: "error",
    WILDFIRE_STREAM_THROTTLE_MS: "50",
    WILDFIRE_MEDIA_DOWNLOAD_DIR: path.join(temp.dir, "media"),
    ...overrides.env,
  };
  const config = loadConfigFromEnv(env);
  const fake = makeFakeSessionFactory(overrides.session);
  const { createApp } = await import("../dist/app.js");
  const app = createApp({
    config,
    logger: createNullLogger(),
    factory: fake.factory,
    modelRuntime: { getAvailable: async () => [{ provider: "fake", id: "fake-model" }] },
  });
  try {
    await app.start();
  } catch (err) {
    await app.stop().catch(() => {});
    await gateway.close().catch(() => {});
    await temp.cleanup().catch(() => {});
    throw err;
  }
  return {
    app,
    config,
    gateway,
    fake,
    temp,
    async close() {
      await app.stop().catch(() => {});
      await gateway.close().catch(() => {});
      await temp.cleanup().catch(() => {});
    },
  };
}

/** 构造一条入站消息的 data 部分。 */
export function inboundData({
  sender = "alice",
  conv = { type: 0, target: "robot-1", line: 0 },
  payload = { type: 1, searchableContent: "hello" },
  messageId = `msg-${Math.random().toString(16).slice(2)}`,
  timestamp = Date.now(),
} = {}) {
  return { sender, conv, payload, messageId, timestamp };
}

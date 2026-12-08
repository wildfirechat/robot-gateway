/**
 * 真实 Pi SDK 端到端测试：
 *   假 robot-gateway（本仓库协议） + 真实 @earendil-works/pi-coding-agent 会话
 *   + 本地假 OpenAI 兼容服务（models.json 自定义 provider）
 *
 * 这条链路验证的是：piAgent.ts 的 ModelRuntime/SessionManager/createAgentSession
 * 用法、prompt 流式事件、stream 回复协议、会话文件持久化。
 * 不访问公网、不需要真实模型凭据。
 */

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createApp } from "../dist/app.js";
import { loadConfigFromEnv } from "../dist/config.js";
import { createNullLogger } from "../dist/logger.js";
import { createModelRuntime, makePiSessionFactory } from "../dist/piAgent.js";
import { inboundData, makeTempDir, startFakeGateway, waitFor } from "./helpers.mjs";

const REPLY_PARTS = ["你好", "，我是", " Pi"];

async function startFakeLlm() {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (!String(req.url).includes("/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      const chunk = (delta, finishReason = null) => ({
        id: "chatcmpl-fake",
        object: "chat.completion.chunk",
        created: 1,
        model: "fake-model",
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      });
      send(chunk({ role: "assistant" }));
      for (const text of REPLY_PARTS) send(chunk({ content: text }));
      send(chunk({}, "stop"));
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: server.address().port,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function writeAgentDir(agentDir, llmPort) {
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        fake: {
          baseUrl: `http://127.0.0.1:${llmPort}/v1`,
          api: "openai-completions",
          apiKey: "dummy-key",
          models: [
            {
              id: "fake-model",
              name: "Fake Model",
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 32000,
              maxTokens: 1024,
            },
          ],
        },
      },
    })
  );
  await writeFile(
    path.join(agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-model" })
  );
}

test("real Pi session answers an IM message end to end", async () => {
  const temp = await makeTempDir("e2e-pi-");
  const gateway = await startFakeGateway();
  const llm = await startFakeLlm();
  const agentDir = path.join(temp.dir, "agent");
  let app;
  try {
    await writeAgentDir(agentDir, llm.port);
    const config = loadConfigFromEnv({
      WILDFIRE_GATEWAY_URL: gateway.url,
      WILDFIRE_ROBOT_ID: "robot-1",
      WILDFIRE_ROBOT_SECRET: "secret",
      WILDFIRE_AGENT_DIR: agentDir,
      WILDFIRE_STATE_DIR: path.join(temp.dir, "state"),
      WILDFIRE_WORKSPACE: path.join(temp.dir, "workspace"),
      WILDFIRE_ALLOW_ALL_USERS: "true",
      WILDFIRE_LOG_LEVEL: "error",
      WILDFIRE_STREAM_THROTTLE_MS: "50",
    });
    const logger = createNullLogger();
    const modelRuntime = await createModelRuntime(config);
    const factory = makePiSessionFactory({ config, logger, modelRuntime });
    app = createApp({ config, logger, factory, modelRuntime });
    await app.start();

    gateway.push(inboundData({ payload: { type: 1, searchableContent: "你好" } }));

    const final = await waitFor(
      () => gateway.state.sent.find((payload) => payload && payload.type === 15),
      { label: "real Pi final reply", timeoutMs: 15000 }
    );
    assert.equal(final.searchableContent, REPLY_PARTS.join(""));

    const generating = gateway.state.sent.filter((payload) => payload && payload.type === 14);
    assert.ok(generating.length >= 1, "expected streaming previews from real Pi events");
    assert.equal(generating[0].content, final.content, "stream id must be stable");

    // 会话文件持久化：sessions.json 记录 + 磁盘上的 Pi 会话 jsonl
    await app.store.flush();
    const stateFile = path.join(temp.dir, "state", "sessions.json");
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    const record = state.sessions["wildfire:user:alice"];
    assert.ok(record, "session mapping should be persisted");
    assert.ok(record.sessionId);
    assert.ok(record.sessionFile, "session file path should be persisted");
    const sessionJsonl = await readFile(record.sessionFile, "utf8");
    assert.match(sessionJsonl, /你好/);

    // /status 能读到真实 Pi 会话信息
    gateway.push(inboundData({ payload: { type: 1, searchableContent: "/status" } }));
    const status = await waitFor(
      () =>
        gateway.state.sent.find(
          (payload) => payload.type === 1 && String(payload.searchableContent).includes("会话状态")
        ),
      { label: "/status reply" }
    );
    assert.match(status.searchableContent, /fake\/fake-model/);
    assert.match(status.searchableContent, /Pi 会话 ID/);
  } finally {
    await app?.stop().catch(() => {});
    await llm.close().catch(() => {});
    await gateway.close().catch(() => {});
    await temp.cleanup().catch(() => {});
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createTestApp, inboundData, sleep, waitFor } from "./helpers.mjs";

function sentOfType(ctx, type) {
  return ctx.gateway.state.sent.filter((payload) => payload && payload.type === type);
}

test("DM message runs a Pi turn and streams back a completed message", async () => {
  const ctx = await createTestApp();
  try {
    ctx.gateway.push(inboundData({ payload: { type: 1, searchableContent: "你好" } }));

    const final = await waitFor(() => sentOfType(ctx, 15).at(-1), { label: "final reply" });
    assert.equal(final.searchableContent, "你好，我是 Pi");
    assert.equal(ctx.fake.sessions.length, 1);
    assert.equal(ctx.fake.sessions[0].prompts.length, 1);
    assert.equal(ctx.fake.sessions[0].prompts[0].text, "你好");

    const generating = sentOfType(ctx, 14);
    assert.ok(generating.length >= 1, "expected streaming previews");
    assert.equal(generating[0].content, final.content, "stream id must be stable");
    assert.equal(generating[0].searchableContent, "…", "placeholder first");

    // 机器人 owner 从 getProfile 读出并记录到状态
    assert.equal(ctx.app.access.getOwner(), "owner-1");
    assert.equal(ctx.app.access.getRobotName(), "PiBot");
  } finally {
    await ctx.close();
  }
});

test("duplicate gateway delivery is processed only once", async () => {
  const ctx = await createTestApp();
  try {
    const data = inboundData({
      payload: { type: 1, searchableContent: "只处理一次" },
      messageId: "dup-1",
    });
    ctx.gateway.push(data);
    ctx.gateway.push(data);
    await waitFor(() => sentOfType(ctx, 15).length >= 1, { label: "first reply" });
    await sleep(200);
    assert.equal(ctx.fake.sessions[0].prompts.length, 1);
    assert.equal(sentOfType(ctx, 15).length, 1);
  } finally {
    await ctx.close();
  }
});

test("group messages require @mention; triggered turns include group context", async () => {
  const ctx = await createTestApp({
    env: { WILDFIRE_ALLOWED_GROUPS: "group-1" },
  });
  try {
    const groupConv = { type: 1, target: "group-1", line: 0 };
    ctx.gateway.push(
      inboundData({
        sender: "bob",
        conv: groupConv,
        payload: { type: 1, searchableContent: "没 @ 机器人" },
      })
    );
    await sleep(200);
    assert.equal(ctx.fake.sessions.length, 0, "unmentioned group message must not start a turn");

    ctx.gateway.push(
      inboundData({
        sender: "bob",
        conv: groupConv,
        payload: {
          type: 1,
          searchableContent: "@PiBot 帮我看看",
          mentionedType: 1,
          mentionedTarget: ["robot-1"],
        },
      })
    );
    const final = await waitFor(() => sentOfType(ctx, 15).at(-1), { label: "group reply" });
    assert.equal(final.searchableContent, "你好，我是 Pi");

    const prompt = ctx.fake.sessions[0].prompts[0].text;
    assert.match(prompt, /\[野火IM 群聊消息\]/);
    assert.match(prompt, /bob/);
    assert.match(prompt, /没 @ 机器人/, "previous group messages become context");
    assert.match(prompt, /帮我看看/);
    // 回复目标是群，不是发送者私聊
    assert.equal(ctx.gateway.state.sent.at(-1).type, 15);
    const groupReplies = ctx.gateway.state.requests.filter(
      (request) => request.method === "sendMessage"
    );
    assert.ok(groupReplies.length >= 1);
  } finally {
    await ctx.close();
  }
});

test("/help replies with plain text and is not sent to the model", async () => {
  const ctx = await createTestApp();
  try {
    ctx.gateway.push(inboundData({ payload: { type: 1, searchableContent: "/help" } }));
    const reply = await waitFor(
      () => ctx.gateway.state.sent.find((payload) => payload.type === 1),
      { label: "/help reply" }
    );
    assert.match(reply.searchableContent, /野火 IM × Pi/);
    assert.match(reply.searchableContent, /\/status/);
    assert.equal(ctx.fake.sessions.length, 0);
  } finally {
    await ctx.close();
  }
});

test("/stop aborts the running turn and cancels the bubble", async () => {
  let releasePrompt;
  const gate = new Promise((resolve) => {
    releasePrompt = resolve;
  });
  const ctx = await createTestApp({
    session: {
      onPrompt: async (session) => {
        await gate;
      },
      onAbort: () => releasePrompt?.(),
    },
  });
  try {
    ctx.gateway.push(inboundData({ payload: { type: 1, searchableContent: "长任务" } }));
    await waitFor(() => ctx.fake.sessions.length === 1 && ctx.fake.sessions[0].prompts.length === 1, {
      label: "prompt started",
    });
    ctx.gateway.push(inboundData({ payload: { type: 1, searchableContent: "/stop" } }));

    await waitFor(() => ctx.fake.sessions[0].aborted === true, { label: "session aborted" });
    const cancelled = await waitFor(() => sentOfType(ctx, 20).at(-1), {
      label: "cancelled bubble",
    });
    assert.equal(cancelled.type, 20);
    const stopReply = ctx.gateway.state.sent.find(
      (payload) => payload.type === 1 && /已停止当前回合/.test(String(payload.searchableContent))
    );
    assert.ok(stopReply, "expected /stop confirmation text");
  } finally {
    releasePrompt?.();
    await sleep(100);
    await ctx.close();
  }
});

test("/new resets the Pi session for the conversation", async () => {
  const ctx = await createTestApp({ env: { WILDFIRE_ADMIN_USERS: "alice" } });
  try {
    ctx.gateway.push(inboundData({ payload: { type: 1, searchableContent: "第一条" } }));
    await waitFor(() => sentOfType(ctx, 15).length >= 1, { label: "first turn" });
    const before = ctx.fake.sessions.length;

    ctx.gateway.push(inboundData({ payload: { type: 1, searchableContent: "/new" } }));
    await waitFor(
      () =>
        ctx.gateway.state.sent.some(
          (payload) => payload.type === 1 && /已开启新会话/.test(String(payload.searchableContent))
        ),
      { label: "/new reply" }
    );
    assert.equal(ctx.fake.sessions.at(-1).disposed, true);
    assert.equal(ctx.fake.sessions.length, before);

    ctx.gateway.push(inboundData({ payload: { type: 1, searchableContent: "第二条" } }));
    await waitFor(() => sentOfType(ctx, 15).length >= 2, { label: "second turn" });
    assert.equal(ctx.fake.sessions.length, before + 1, "a fresh session must be created");
  } finally {
    await ctx.close();
  }
});

test("fail-closed access control blocks strangers (DM reply + no turn)", async () => {
  const ctx = await createTestApp({
    env: {
      WILDFIRE_ALLOW_ALL_USERS: "false",
      WILDFIRE_ALLOWED_USERS: "alice",
      WILDFIRE_DENIED_MESSAGE: "不允许使用",
    },
  });
  try {
    ctx.gateway.push(
      inboundData({ sender: "stranger", payload: { type: 1, searchableContent: "hi" } })
    );
    const denied = await waitFor(
      () => ctx.gateway.state.sent.find((payload) => payload.type === 1),
      { label: "denied reply" }
    );
    assert.equal(denied.searchableContent, "不允许使用");
    await sleep(200);
    assert.equal(ctx.fake.sessions.length, 0);
  } finally {
    await ctx.close();
  }
});

test("image message with blocked media URL degrades to text instead of failing", async () => {
  const ctx = await createTestApp();
  try {
    ctx.gateway.push(
      inboundData({
        payload: {
          type: 3,
          remoteMediaUrl: "http://127.0.0.1:9/blocked.png",
          searchableContent: "",
        },
      })
    );
    const final = await waitFor(() => sentOfType(ctx, 15).at(-1), { label: "image turn reply" });
    assert.equal(final.searchableContent, "你好，我是 Pi");
    const prompt = ctx.fake.sessions[0].prompts[0];
    assert.match(prompt.text, /图片/);
    assert.equal(prompt.options?.images, undefined, "blocked media must not produce image blocks");
  } finally {
    await ctx.close();
  }
});

test("turn failures are reported to the user", async () => {
  const ctx = await createTestApp({
    session: {
      onPrompt: async () => {
        throw new Error("401 Unauthorized: invalid api key");
      },
    },
  });
  try {
    ctx.gateway.push(inboundData({ payload: { type: 1, searchableContent: "会失败" } }));
    const final = await waitFor(() => sentOfType(ctx, 15).at(-1), { label: "failure reply" });
    assert.match(final.searchableContent, /认证失败/);
  } finally {
    await ctx.close();
  }
});

test("gateway auth failure makes start() reject with a fatal error", async () => {
  await assert.rejects(
    () =>
      createTestApp({ gateway: { authFailed: true } }).then((ctx) => ctx.close()),
    /鉴权失败/
  );
});

test("Pi session creation failure produces actionable guidance", async () => {
  const ctx = await createTestApp({
    session: { createError: new Error("No models available. Run `pi /login` first.") },
  });
  try {
    ctx.gateway.push(inboundData({ payload: { type: 1, searchableContent: "hi" } }));
    const reply = await waitFor(
      () => ctx.gateway.state.sent.find((payload) => payload.type === 1),
      { label: "session creation error reply" }
    );
    assert.match(reply.searchableContent, /无法创建 Pi 会话/);
    assert.match(reply.searchableContent, /pi \/login/);
  } finally {
    await ctx.close();
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { ReplyStream, describeTurnFailure, extractAssistantText } from "../dist/reply.js";

const CONV = { type: 0, target: "alice", line: 0 };
const CONFIG = {
  streamThrottleMs: 50,
  initialPlaceholder: "…",
  noReplyToken: "NO_REPLY",
  media: { outboundEnabled: true },
};

function makeSender() {
  const sent = [];
  const media = [];
  const sender = {
    sent,
    media,
    async send(_conversation, payload) {
      sent.push(payload);
      return true;
    },
    async sendOutboundMedia(_conversation, text, items) {
      media.push({ text, items });
      return items.length;
    },
  };
  return sender;
}

function makeStream(sender, overrides = {}) {
  return new ReplyStream({
    sender,
    conversation: CONV,
    config: CONFIG,
    ...overrides,
  });
}

function emitText(stream, text) {
  stream.handleEvent({
    type: "message_update",
    message: { role: "assistant" },
    assistantMessageEvent: { type: "text_delta", delta: text },
  });
}

function emitFinal(stream, text, extra = {}) {
  stream.handleEvent({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      stopReason: "stop",
      ...extra,
    },
  });
}

test("streams a placeholder, then a completed message with the same stream id", async () => {
  const sender = makeSender();
  const stream = makeStream(sender);
  await stream.start();
  assert.equal(sender.sent.length, 1);
  assert.equal(sender.sent[0].type, 14);
  assert.equal(sender.sent[0].searchableContent, "…");

  emitText(stream, "你好");
  emitText(stream, "世界");
  await delay(80); // 让节流窗口过去

  emitFinal(stream, "你好世界");
  await stream.finish();

  const final = sender.sent.at(-1);
  assert.equal(final.type, 15);
  assert.equal(final.searchableContent, "你好世界");
  assert.equal(final.content, stream.streamId);
  assert.equal(sender.sent[0].content, stream.streamId);
  // 中间预览是 generating（内容为累积文本）
  const previews = sender.sent.filter((payload) => payload.type === 14);
  assert.ok(previews.length >= 2, "expected at least one throttled preview");
  assert.ok(previews.some((payload) => payload.searchableContent === "你好世界"));
});

test("NO_REPLY and empty replies cancel the bubble with type 20", async () => {
  const sender = makeSender();
  const stream = makeStream(sender);
  await stream.start();
  emitFinal(stream, "NO_REPLY");
  await stream.finish();
  assert.equal(sender.sent.at(-1).type, 20);

  const sender2 = makeSender();
  const stream2 = makeStream(sender2);
  await stream2.start();
  await stream2.finish();
  assert.equal(sender2.sent.at(-1).type, 20);
});

test("aborted turns emit a cancelled message", async () => {
  const sender = makeSender();
  const stream = makeStream(sender);
  await stream.start();
  emitText(stream, "半截");
  emitFinal(stream, "半截", { stopReason: "aborted" });
  await stream.finish();
  assert.equal(sender.sent.at(-1).type, 20);
});

test("model errors are mapped to readable failure text", async () => {
  const sender = makeSender();
  const stream = makeStream(sender);
  await stream.start();
  emitFinal(stream, "", { stopReason: "error", errorMessage: "429 Too Many Requests" });
  await stream.finish();
  const final = sender.sent.at(-1);
  assert.equal(final.type, 15);
  assert.match(final.searchableContent, /限流/);
});

test("describeTurnFailure classifies common failures", () => {
  assert.match(describeTurnFailure("401 Unauthorized"), /认证失败/);
  assert.match(describeTurnFailure("insufficient balance"), /余额/);
  assert.match(describeTurnFailure("429 rate limit exceeded"), /限流/);
  assert.match(describeTurnFailure("503 Service Unavailable"), /5xx/);
  assert.match(describeTurnFailure("fetch failed: ECONNREFUSED"), /网络/);
  assert.match(describeTurnFailure("maximum context length exceeded"), /上下文/);
  assert.match(describeTurnFailure(""), /执行失败/);
  assert.match(describeTurnFailure("weird internal failure", ""), /weird internal failure/);
});

test("outbound media markers are stripped and uploaded", async () => {
  const sender = makeSender();
  const stream = makeStream(sender);
  await stream.start();
  emitFinal(stream, "报告在这里 [file:/tmp/report.pdf]，请查收");
  await stream.finish();
  assert.equal(sender.media.length, 1);
  assert.equal(sender.media[0].items.length, 1);
  assert.equal(sender.media[0].items[0].path, "/tmp/report.pdf");
  const final = sender.sent.at(-1);
  assert.equal(final.type, 15);
  assert.equal(final.searchableContent, "报告在这里 ，请查收");
});

test("media-only replies send a paperclip marker", async () => {
  const sender = makeSender();
  const stream = makeStream(sender);
  await stream.start();
  emitFinal(stream, "[image:/tmp/a.png]");
  await stream.finish();
  assert.equal(sender.sent.at(-1).searchableContent, "📎");
});

test("fail() surfaces a readable error message", async () => {
  const sender = makeSender();
  const stream = makeStream(sender);
  await stream.start();
  await stream.fail(new Error("boom"));
  const final = sender.sent.at(-1);
  assert.equal(final.type, 15);
  assert.match(final.searchableContent, /boom/);
});

test("extractAssistantText joins text blocks only", () => {
  assert.equal(
    extractAssistantText({
      content: [
        { type: "text", text: "a" },
        { type: "toolCall", name: "bash", arguments: {} },
        { type: "text", text: "b" },
      ],
    }),
    "ab"
  );
  assert.equal(extractAssistantText({ content: "plain" }), "plain");
  assert.equal(extractAssistantText({}), "");
});

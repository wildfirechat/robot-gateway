import test from "node:test";
import assert from "node:assert/strict";
import {
  conversationKey,
  decodeQuoteFromPayload,
  dedupKey,
  extractMentionedUids,
  extractPayloadInfo,
  isMentionedForRobot,
  isSelfMessage,
  isSupportedPayloadType,
  parseInbound,
  replyConversation,
  shouldRespondToGroup,
  stripLeadingMention,
} from "../dist/protocol.js";

const baseConfig = {
  requireMention: true,
  groupKeywordTriggers: false,
  helpKeywords: ["帮", "请"],
  robotId: "robot-1",
};

test("conversationKey normalizes case and distinguishes dm/group", () => {
  assert.equal(conversationKey(false, "Alice"), "wildfire:user:alice");
  assert.equal(conversationKey(true, "GROUP-1"), "wildfire:group:group-1");
});

test("replyConversation targets the sender for DMs and the group for groups", () => {
  const dm = replyConversation({ type: 0, target: "robot-1", line: 0 }, "alice");
  assert.deepEqual(dm, { type: 0, target: "alice", line: 0 });
  const group = replyConversation({ type: 1, target: "group-1", line: 0 }, "alice");
  assert.deepEqual(group, { type: 1, target: "group-1", line: 0 });
});

test("payload types: content types only", () => {
  for (const type of [1, 2, 3, 4, 5]) assert.equal(isSupportedPayloadType(type), true, String(type));
  for (const type of [0, 14, 15, 20, 90, 104]) {
    assert.equal(isSupportedPayloadType(type), false, String(type));
  }
});

test("extractPayloadInfo maps wildcard message types", () => {
  assert.equal(extractPayloadInfo({ type: 1, searchableContent: "hi" }).text, "hi");
  assert.equal(extractPayloadInfo({ type: 1, content: "fallback" }).text, "fallback");
  assert.deepEqual(extractPayloadInfo({ type: 3, remoteMediaUrl: "http://x/a.png" }), {
    text: "[图片]",
    mediaUrl: "http://x/a.png",
  });
  assert.match(extractPayloadInfo({ type: 2, mediaUrl: "http://x/a.amr", duration: 3 }).text, /语音 3s/);
  assert.match(extractPayloadInfo({ type: 5, searchableContent: "a.pdf", mediaUrl: "u" }).text, /a\.pdf/);
});

test("mention detection follows mentionedType/mentionedTarget", () => {
  assert.equal(isMentionedForRobot({ mentionedType: 2 }, "robot-1"), true);
  assert.equal(isMentionedForRobot({ mentionedType: 1, mentionedTarget: ["u1", "robot-1"] }, "robot-1"), true);
  assert.equal(isMentionedForRobot({ mentionedType: 1, mentionedTarget: ["u1"] }, "robot-1"), false);
  assert.equal(isMentionedForRobot({ mentionedType: 0, mentionedTarget: ["robot-1"] }, "robot-1"), false);
  assert.deepEqual(extractMentionedUids({ mentionedType: 1, mentionedTarget: '["a"]' }), ["a"]);
});

test("group trigger policy: mention required by default", () => {
  assert.equal(shouldRespondToGroup("hello", { mentionedType: 0 }, baseConfig), false);
  assert.equal(shouldRespondToGroup("hello", { mentionedType: 1, mentionedTarget: ["robot-1"] }, baseConfig), true);
  // 未开启关键词触发时，问号也不触发
  assert.equal(shouldRespondToGroup("这个怎么办？", { mentionedType: 0 }, baseConfig), false);
  const keywordConfig = { ...baseConfig, groupKeywordTriggers: true };
  assert.equal(shouldRespondToGroup("这个怎么办？", { mentionedType: 0 }, keywordConfig), true);
  assert.equal(shouldRespondToGroup("请分析一下", { mentionedType: 0 }, keywordConfig), true);
  // requireMention=false：所有群消息都触发
  assert.equal(
    shouldRespondToGroup("hello", { mentionedType: 0 }, { ...baseConfig, requireMention: false }),
    true
  );
});

test("stripLeadingMention removes @bot prefix only", () => {
  assert.equal(stripLeadingMention("@PiBot /help", "PiBot"), "/help");
  assert.equal(stripLeadingMention("  @PiBot 你好", "PiBot"), "你好");
  // 未知 @ 名字保留（可能是 @ 其他成员）
  assert.equal(stripLeadingMention("@Alice 你好", "PiBot"), "@Alice 你好");
  assert.equal(stripLeadingMention("没有提及", "PiBot"), "没有提及");
});

test("quote decoding tolerates base64 garbage and long uid", () => {
  const payload = JSON.stringify({ quote: { u: "9007199254740993", i: "u1", n: "张三", d: "原文" } });
  const b64 = Buffer.from(payload + "garbage").toString("base64");
  const quote = decodeQuoteFromPayload({ binaryContent: b64 });
  assert.equal(quote.uid, "9007199254740993");
  assert.equal(quote.name, "张三");
  assert.equal(decodeQuoteFromPayload({}), null);
});

test("dedupKey prefers message id and falls back to content signature", () => {
  assert.equal(dedupKey({ messageId: "m1" }), "id:m1");
  const a = dedupKey({ sender: "u1", conv: { type: 2, target: "g" }, payload: { type: 1, searchableContent: "x" }, timestamp: 1 });
  const b = dedupKey({ sender: "u1", conv: { type: 2, target: "g" }, payload: { type: 1, searchableContent: "x" }, timestamp: 1 });
  assert.equal(a, b);
  assert.match(a, /^sig:/);
});

test("parseInbound rejects control payloads and malformed frames", () => {
  assert.equal(parseInbound(null), null);
  assert.equal(parseInbound({ sender: "u1" }), null);
  assert.equal(
    parseInbound({ sender: "u1", conv: { type: 0, target: "r" }, payload: { type: 14 } }),
    null
  );
  const parsed = parseInbound({
    sender: "alice",
    conv: { type: 1, target: "g1", line: 2 },
    payload: { type: 1, searchableContent: "@PiBot hi", mentionedType: 1, mentionedTarget: ["robot-1"] },
    messageId: "m1",
    timestamp: 42,
  });
  assert.equal(parsed.key, "wildfire:group:g1");
  assert.equal(parsed.isGroup, true);
  assert.equal(parsed.text, "@PiBot hi");
  assert.deepEqual(parsed.mentionedUids, ["robot-1"]);
  assert.equal(parsed.timestamp, 42);
});

test("isSelfMessage filters the robot's own messages", () => {
  assert.equal(isSelfMessage("robot-1", "robot-1"), true);
  assert.equal(isSelfMessage("alice", "robot-1"), false);
});

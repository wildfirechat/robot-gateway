/**
 * WildFire IM protocol helpers shared by the inbound dispatcher, commands and
 * the reply stream. Pure functions only (no I/O) so they can be unit tested.
 *
 * 消息结构参考 client.js 的 PushMessage：
 *   { type: "message", data: { sender, conv: {type,target,line}, payload, messageId?, timestamp? } }
 */

import { createHash } from "node:crypto";
import type { WildfireConfig } from "./config.js";

export const CONV_TYPE_SINGLE = 0;
export const CONV_TYPE_GROUP = 1;
export const CONV_TYPE_CHANNEL = 2;

export const MESSAGE_TYPE_TEXT = 1;
export const MESSAGE_TYPE_VOICE = 2;
export const MESSAGE_TYPE_IMAGE = 3;
export const MESSAGE_TYPE_VIDEO = 4;
export const MESSAGE_TYPE_FILE = 5;

/** 野火流式文本协议：14=生成中（全量替换），15=生成完成，20=取消生成。 */
export const STREAM_TYPE_GENERATING = 14;
export const STREAM_TYPE_GENERATED = 15;
export const STREAM_TYPE_CANCELLED = 20;

export interface ConversationRef {
  type: number;
  target: string;
  line: number;
}

export interface ParsedInbound {
  sender: string;
  conversation: ConversationRef;
  isGroup: boolean;
  key: string;
  payloadType: number;
  text: string;
  mediaUrl?: string;
  mediaName?: string;
  messageId?: string;
  timestamp: number;
  mentionedType: number;
  mentionedUids: string[];
  quote?: { uid?: string; sender?: string; name?: string; digest?: string };
}

const SUPPORTED_PAYLOAD_TYPES = new Set([
  MESSAGE_TYPE_TEXT,
  MESSAGE_TYPE_VOICE,
  MESSAGE_TYPE_IMAGE,
  MESSAGE_TYPE_VIDEO,
  MESSAGE_TYPE_FILE,
]);

/** 是否是需要交给 agent 的消息类型（14/15/20 等控制消息一律忽略）。 */
export function isSupportedPayloadType(type: number): boolean {
  return SUPPORTED_PAYLOAD_TYPES.has(type);
}

/** 会话键：大小写归一，保证同一条会话在重启/不同客户端大小写下稳定。 */
export function conversationKey(isGroup: boolean, target: string): string {
  return (isGroup ? `wildfire:group:${target}` : `wildfire:user:${target}`).toLowerCase();
}

/** 会话是否是群/频道（频道按群处理：回复发到频道）。 */
export function isGroupConversation(conv: ConversationRef): boolean {
  return conv.type === CONV_TYPE_GROUP || conv.type === CONV_TYPE_CHANNEL;
}

/** 回复目标：私聊回复给发送者，群聊回复到群。 */
export function replyConversation(conv: ConversationRef, sender: string): ConversationRef {
  return {
    type: conv.type,
    target: conv.type === CONV_TYPE_SINGLE ? sender : conv.target,
    line: conv.line ?? 0,
  };
}

/** 从 payload 里挑选媒体 URL（不同客户端/媒体类型的字段名不一致）。 */
export function pickMediaUrl(payload: any): string | undefined {
  const candidates = [
    payload?.remoteMediaUrl,
    payload?.mediaUrl,
    payload?.remoteUrl,
    payload?.url,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

/**
 * 提取文本与媒体信息：
 * - 文本：searchableContent 优先，其次 content
 * - 图片/语音/视频/文件：返回占位文本 + 媒体 URL
 */
export function extractPayloadInfo(payload: any): {
  text: string;
  mediaUrl?: string;
  mediaName?: string;
} {
  const mediaUrl = pickMediaUrl(payload);
  const type = Number(payload?.type);
  switch (type) {
    case MESSAGE_TYPE_TEXT:
      return { text: String(payload?.searchableContent ?? payload?.content ?? "") };
    case MESSAGE_TYPE_VOICE: {
      const duration = payload?.duration ? ` ${payload.duration}s` : "";
      return { text: `[语音${duration}]`, mediaUrl };
    }
    case MESSAGE_TYPE_IMAGE:
      return { text: "[图片]", mediaUrl };
    case MESSAGE_TYPE_VIDEO: {
      const duration = payload?.duration ? ` ${payload.duration}s` : "";
      return { text: `[视频${duration}]`, mediaUrl };
    }
    case MESSAGE_TYPE_FILE: {
      const name = String(payload?.searchableContent ?? payload?.name ?? "");
      return { text: `[文件]${name ? " " + name : ""}`, mediaUrl, mediaName: name || undefined };
    }
    default:
      return {
        text: String(payload?.searchableContent ?? `暂不支持的消息类型: ${String(payload?.type)}`),
        mediaUrl,
      };
  }
}

/** payload 里 @ 的 uid 列表（mentionedType=1）。 */
export function extractMentionedUids(payload: any): string[] {
  try {
    if (Number(payload?.mentionedType) !== 1) return [];
    const raw = payload?.mentionedTarget;
    if (Array.isArray(raw)) {
      return raw.filter((uid: any): uid is string => typeof uid === "string" && uid.length > 0);
    }
    if (typeof raw === "string" && raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return parsed.filter((uid: any): uid is string => typeof uid === "string" && uid.length > 0);
        }
      } catch {
        return [raw];
      }
    }
  } catch {
    // 解析失败按无 @ 处理
  }
  return [];
}

/**
 * 群消息是否 @ 了机器人：
 * - mentionedType=2：@所有人 → 命中
 * - mentionedType=1：@指定成员，机器人 uid 在 mentionedTarget 中才命中
 */
export function isMentionedForRobot(payload: any, robotId: string): boolean {
  const mentionedType = Number(payload?.mentionedType);
  if (mentionedType === 2) return true;
  if (mentionedType !== 1) return false;
  if (!robotId) return false;
  return extractMentionedUids(payload).includes(robotId);
}

/**
 * 群聊触发策略：
 * - requireMention=false：所有群消息都触发；
 * - requireMention=true：@机器人触发；`groupKeywordTriggers` 打开后，
 *   以问号结尾或命中帮助关键词也触发。
 */
export function shouldRespondToGroup(
  text: string,
  payload: any,
  config: Pick<
    WildfireConfig,
    "requireMention" | "groupKeywordTriggers" | "helpKeywords" | "robotId"
  >
): boolean {
  if (!config.requireMention) return true;
  if (isMentionedForRobot(payload, config.robotId)) return true;
  if (!config.groupKeywordTriggers) return false;
  const trimmed = text.trim();
  if (/[？?]$/.test(trimmed)) return true;
  return config.helpKeywords.some((keyword) => keyword && trimmed.includes(keyword));
}

/**
 * 去掉群里 `@机器人名` 前缀（客户端会把 @ 显示名写进正文）。
 * 只剥离开头连续的 @token，避免误删正文里的 @。
 */
export function stripLeadingMention(text: string, robotName?: string): string {
  let result = text.replace(/^\s+/, "");
  for (let i = 0; i < 5; i++) {
    const match = /^@(\S+)\s*/.exec(result);
    if (!match) break;
    const name = match[1];
    // 只有已知机器人名字、或 @xxx 后紧跟内容时才剥离一次；未知名字保留第一个。
    if (robotName && name !== robotName && !name.startsWith(robotName)) break;
    result = result.slice(match[0].length);
    break;
  }
  return result.trim();
}

/**
 * 解析客户端引用消息：野火客户端把被引消息信息 base64 编码放在
 * payload.binaryContent（网关收到的 payload 里字段名可能是 base64edData），
 * 形如 {"quote":{"u":messageUid,"i":userId,"n":userName,"d":digest}}。
 * 返回解码后的 quote 对象；无引用/解析失败返回 null。
 */
export function decodeQuoteFromPayload(
  payload: any
): { uid?: string; sender?: string; name?: string; digest?: string } | null {
  const b64 = payload?.binaryContent ?? payload?.base64edData ?? payload?.localBinaryContent;
  if (!b64) return null;
  try {
    let buf: Buffer;
    if (typeof b64 === "string") {
      buf = Buffer.from(b64, "base64");
    } else if (b64 instanceof Uint8Array) {
      buf = Buffer.from(b64);
    } else {
      buf = Buffer.from(new Uint8Array(b64 as ArrayBuffer));
    }
    let str = buf.toString("utf8");
    const end = str.lastIndexOf("}");
    if (end >= 0) str = str.slice(0, end + 1);
    // long 精度保护：quote 的 "u"(消息 uid) 是裸 JSON 数字，先转字符串再 parse。
    str = str.replace(/"u"\s*:\s*(\d+)/, '"u":"$1"');
    const obj = JSON.parse(str);
    if (!obj || typeof obj !== "object") return null;
    const quote = obj.quote ?? obj;
    return {
      uid: quote?.u !== undefined ? String(quote.u) : undefined,
      sender: quote?.i !== undefined ? String(quote.i) : undefined,
      name: quote?.n !== undefined ? String(quote.n) : undefined,
      digest: quote?.d !== undefined ? String(quote.d) : undefined,
    };
  } catch {
    return null;
  }
}

/** 网关把同一条消息推给机器人的每个连接，用消息 id 去重；缺失时退化为内容签名。 */
export function dedupKey(data: any): string {
  const id = data?.messageId ?? data?.messageUid;
  if (id !== undefined && id !== null && String(id).length > 0) return `id:${String(id)}`;
  const signature = JSON.stringify([
    String(data?.sender ?? ""),
    Number(data?.conv?.type ?? -1),
    String(data?.conv?.target ?? ""),
    Number(data?.payload?.type ?? -1),
    String(data?.payload?.searchableContent ?? data?.payload?.content ?? ""),
    String(data?.timestamp ?? ""),
  ]);
  return `sig:${createHash("sha1").update(signature).digest("hex")}`;
}

/** 解析网关推送的 message 帧；不是内容消息则返回 null。 */
export function parseInbound(data: any): ParsedInbound | null {
  if (!data || typeof data !== "object") return null;
  const sender = typeof data.sender === "string" ? data.sender : "";
  const conv = data.conv;
  const payload = data.payload;
  if (!sender || !conv || typeof conv !== "object" || !payload || typeof payload !== "object") {
    return null;
  }
  const payloadType = Number(payload.type);
  if (!isSupportedPayloadType(payloadType)) return null;

  const conversation: ConversationRef = {
    type: Number(conv.type ?? CONV_TYPE_SINGLE),
    target: String(conv.target ?? ""),
    line: Number.isFinite(Number(conv.line)) ? Number(conv.line) : 0,
  };
  const isGroup = isGroupConversation(conversation);
  const info = extractPayloadInfo(payload);
  const quote = decodeQuoteFromPayload(payload) ?? undefined;

  return {
    sender,
    conversation,
    isGroup,
    key: conversationKey(isGroup, isGroup ? conversation.target : sender),
    payloadType,
    text: info.text,
    mediaUrl: info.mediaUrl,
    mediaName: info.mediaName,
    messageId:
      data.messageId !== undefined
        ? String(data.messageId)
        : data.messageUid !== undefined
          ? String(data.messageUid)
          : undefined,
    timestamp: Number(data.timestamp) || Date.now(),
    mentionedType: Number(payload.mentionedType ?? 0),
    mentionedUids: extractMentionedUids(payload),
    quote: quote
      ? {
          uid: quote.uid,
          sender: quote.sender,
          name: quote.name,
          digest: quote.digest,
        }
      : undefined,
  };
}

/** 日志用短预览。 */
export function safePreview(value: string, maxLen = 120): string {
  if (!value) return "";
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length <= maxLen ? compact : `${compact.slice(0, maxLen)}...`;
}

/** 机器人自身发送的消息不要回环处理。 */
export function isSelfMessage(sender: string, robotId: string): boolean {
  return !!robotId && sender === robotId;
}

/**
 * 单个回合的流式回复桥：把 Pi 的 assistant 事件转成野火的流式文本协议。
 *
 * 协议（与 dsh-plugin / 多端一致）：
 *  - type=14 StreamingTextGenerating：生成中，客户端按 streamId 全量替换气泡内容；
 *  - type=15 StreamingTextGenerated：最终文本（落库）；
 *  - type=20：取消生成，客户端按 streamId 删除生成中/已生成气泡。
 *
 * 设计要点：
 *  - 发送做节流（默认 300ms），且串行化，避免 WS 请求乱序/堆积；
 *  - 最终文本以 Pi 的 `message_end`（权威消息）为准，delta 只用于预览；
 *  - 错误/取消/NO_REPLY 都不会在 IM 里留下半截气泡；
 *  - 通过 StreamSender 注入发送实现，便于离线单测。
 */

import { randomUUID } from "node:crypto";
import {
  StreamingTextGeneratedMessageContent,
  StreamingTextGeneratingMessageContent,
} from "@wildfirechat/server-sdk";
import type { WildfireConfig } from "./config.js";
import type { Logger } from "./logger.js";
import {
  extractOutboundMedia,
  type OutboundMedia,
} from "./media.js";
import {
  STREAM_TYPE_CANCELLED,
  type ConversationRef,
} from "./protocol.js";

export interface StreamSender {
  /** 发送一条已经 encode 好的 payload；返回是否成功。 */
  send(conversation: ConversationRef, payload: any): Promise<boolean>;
  /** 上传并发送出站媒体；返回成功条数。 */
  sendOutboundMedia?(
    conversation: ConversationRef,
    text: string,
    media: OutboundMedia[]
  ): Promise<number>;
}

export interface ReplyStreamOptions {
  sender: StreamSender;
  conversation: ConversationRef;
  config: WildfireConfig;
  logger?: Logger;
  streamId?: string;
  now?: () => number;
}

export interface AssistantOutcome {
  text: string;
  stopReason?: string;
  errorMessage?: string;
  aborted: boolean;
}

const MAX_ERROR_MESSAGE_LENGTH = 400;

export function describeTurnFailure(rawMessage: string | undefined): string {
  const message = String(rawMessage ?? "").trim();
  if (/401|403|unauthor|invalid api key|no api key|authentication/i.test(message)) {
    return "⚠️ 认证失败：请检查 Pi 的模型凭据（`pi /login`、~/.pi/agent/auth.json 或环境变量）。";
  }
  if (/402|quota|balance|insufficient|credit/i.test(message)) {
    return "⚠️ 余额/配额不足：请检查模型账号额度后重试。";
  }
  if (/429|rate limit|too many requests|overloaded/i.test(message)) {
    return "⚠️ 请求被限流：请稍后重试，或降低并发。";
  }
  if (/\b5\d\d\b|server error|internal error|bad gateway|service unavailable/i.test(message)) {
    return "⚠️ 模型服务异常（5xx）：请稍后重试。";
  }
  if (/timeout|timed out|econn|socket|network|fetch failed|ENOTFOUND|ECONNREFUSED/i.test(message)) {
    return "⚠️ 网络异常：到模型服务的连接失败，请稍后重试。";
  }
  if (/context|token.{0,20}(limit|overflow)|too long|maximum context/i.test(message)) {
    return "⚠️ 会话上下文超长：可发送 /new 开新会话后重试。";
  }
  if (!message) return "⚠️ 本轮执行失败（模型没有返回可用的输出）。";
  const clipped =
    message.length > MAX_ERROR_MESSAGE_LENGTH ? message.slice(0, MAX_ERROR_MESSAGE_LENGTH) + "…" : message;
  return `⚠️ 本轮执行失败：${clipped}`;
}

/** 从 assistant message 的 content 中提取纯文本。 */
export function extractAssistantText(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block: any) => block && block.type === "text" && typeof block.text === "string")
    .map((block: any) => block.text)
    .join("");
}

export class ReplyStream {
  readonly streamId: string;
  private readonly sender: StreamSender;
  private readonly conversation: ConversationRef;
  private readonly config: WildfireConfig;
  private readonly logger?: Logger;
  private readonly now: () => number;

  /** 流式预览文本（text_delta 累积）。 */
  private previewText = "";
  /** 权威最终文本（message_end）。 */
  private finalText = "";
  private stopReason?: string;
  private errorMessage?: string;
  private aborted = false;
  private closed = false;
  private lastSentText: string | undefined;
  private lastSentAt = 0;
  private flushTimer?: NodeJS.Timeout;
  private sendChain: Promise<void> = Promise.resolve();

  constructor(options: ReplyStreamOptions) {
    this.sender = options.sender;
    this.conversation = options.conversation;
    this.config = options.config;
    this.logger = options.logger;
    this.streamId = options.streamId ?? randomUUID();
    this.now = options.now ?? (() => Date.now());
  }

  get text(): string {
    return this.finalText || this.previewText;
  }

  /** 回合开始：先发一个占位气泡，让用户知道机器人已收到。 */
  async start(): Promise<void> {
    const placeholder = this.config.initialPlaceholder;
    this.lastSentText = placeholder;
    this.lastSentAt = this.now();
    await this.enqueueSend(placeholder);
  }

  /** 消费 Pi 会话事件。调用方保证只在当前回合内转发。 */
  handleEvent(event: any): void {
    if (this.closed) return;
    switch (event?.type) {
      case "message_update": {
        const update = event.assistantMessageEvent;
        if (update?.type === "text_delta" && typeof update.delta === "string") {
          this.previewText += update.delta;
          this.scheduleFlush();
        }
        break;
      }
      case "message_end": {
        const message = event.message;
        if (message?.role === "assistant") {
          const text = extractAssistantText(message);
          if (text.trim()) this.finalText = text;
          if (message.stopReason) this.stopReason = message.stopReason;
          if (message.errorMessage) this.errorMessage = message.errorMessage;
          if (message.stopReason === "aborted") this.aborted = true;
        }
        break;
      }
      case "agent_settled": {
        if (event.aborted) this.aborted = true;
        break;
      }
      case "auto_retry_start": {
        this.logger?.info(
          `[wildfire] model request retry ${event.attempt}/${event.maxAttempts}: ${String(
            event.errorMessage ?? ""
          ).slice(0, 200)}`
        );
        break;
      }
      case "auto_retry_end": {
        if (event.success === false) {
          this.stopReason = "error";
          this.errorMessage = String(event.finalError ?? "model request failed after retries");
        }
        break;
      }
      default:
        break;
    }
  }

  private scheduleFlush(): void {
    if (this.closed) return;
    const elapsed = this.now() - this.lastSentAt;
    if (elapsed >= this.config.streamThrottleMs) {
      this.flushPreview();
      return;
    }
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flushPreview();
    }, Math.max(0, this.config.streamThrottleMs - elapsed));
    this.flushTimer.unref?.();
  }

  private flushPreview(): void {
    if (this.closed) return;
    const text = this.previewText;
    if (!text.trim()) return;
    if (text === this.lastSentText) return;
    this.lastSentText = text;
    this.lastSentAt = this.now();
    void this.enqueueSend(text);
  }

  private enqueueSend(text: string): Promise<void> {
    this.sendChain = this.sendChain
      .then(async () => {
        const content = new StreamingTextGeneratingMessageContent();
        content.text = text;
        content.streamId = this.streamId;
        const ok = await this.sender.send(this.conversation, content.encode());
        if (!ok) this.logger?.warn("[wildfire] streaming update send failed");
      })
      .catch((err: any) => {
        this.logger?.warn(`[wildfire] streaming update failed: ${String(err?.message ?? err)}`);
      });
    return this.sendChain;
  }

  private async sendFinal(text: string): Promise<void> {
    const content = new StreamingTextGeneratedMessageContent();
    content.text = text;
    content.streamId = this.streamId;
    const ok = await this.sender.send(this.conversation, content.encode());
    if (!ok) {
      this.logger?.warn("[wildfire] final reply send failed");
    }
  }

  private async sendCancelled(reason: string): Promise<void> {
    const payload = {
      type: STREAM_TYPE_CANCELLED,
      mentionedType: 0,
      mentionedTargets: [],
      searchableContent: reason,
      content: this.streamId,
    };
    const ok = await this.sender.send(this.conversation, payload);
    if (!ok) this.logger?.warn("[wildfire] cancelled reply send failed");
  }

  private outcome(): AssistantOutcome {
    return {
      text: (this.finalText || this.previewText).trim(),
      stopReason: this.stopReason,
      errorMessage: this.errorMessage,
      aborted: this.aborted,
    };
  }

  /** 回合结束（prompt resolve 后调用）：发送最终结果。 */
  async finish(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearTimer();
    await this.sendChain;

    const outcome = this.outcome();
    if (outcome.aborted) {
      await this.sendCancelled("生成已取消");
      return;
    }
    if (outcome.stopReason === "error") {
      await this.sendFinal(describeTurnFailure(outcome.errorMessage));
      return;
    }
    if (!outcome.text) {
      await this.sendCancelled("生成已取消");
      return;
    }
    if (outcome.text.toUpperCase() === this.config.noReplyToken.toUpperCase()) {
      await this.sendCancelled("生成已取消");
      return;
    }

    const { text, media } = extractOutboundMedia(outcome.text);
    let mediaSent = 0;
    if (media.length > 0 && this.config.media.outboundEnabled && this.sender.sendOutboundMedia) {
      try {
        mediaSent = await this.sender.sendOutboundMedia(this.conversation, text, media);
      } catch (err: any) {
        this.logger?.warn(`[wildfire] outbound media send failed: ${String(err?.message ?? err)}`);
      }
    }
    const body = text.trim() || (mediaSent > 0 ? "📎" : "");
    if (!body) {
      await this.sendCancelled("生成已取消");
      return;
    }
    await this.sendFinal(body);
  }

  /** 回合失败：把可读的失败原因发给用户。 */
  async fail(error: unknown): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearTimer();
    await this.sendChain;
    const message = error instanceof Error ? error.message : String(error ?? "");
    await this.sendFinal(describeTurnFailure(message));
  }

  /** 主动取消（/stop、超时等）。 */
  async cancel(reason = "生成已取消"): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearTimer();
    await this.sendChain;
    await this.sendCancelled(reason);
  }

  private clearTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
  }
}

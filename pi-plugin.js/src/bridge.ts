/**
 * 入站消息 → Pi 会话的总调度器。
 *
 * 一条野火消息的处理链路：
 *   1. 解析/去重/自消息过滤；
 *   2. 白名单 + 限流审计（fail-closed）；
 *   3. 群聊触发策略（@ / 问号 / 关键词）；
 *   4. 斜杠命令直接处理（不进模型）；
 *   5. 其余消息进入该会话的串行队列：媒体下载 → 组装提示词 → Pi prompt →
 *      流式回复（type 14/15/20）；同一会话同一时刻只跑一个回合。
 *
 * 群聊会维护最近消息环形缓冲，触发回合时注入上下文（Pi 没有 IM 群历史）。
 */

import type { AccessControl } from "./access.js";
import { handleCommand, looksLikeCommand, type CommandContext } from "./commands.js";
import type { WildfireConfig } from "./config.js";
import type { Gateway } from "./gateway.js";
import type { Logger } from "./logger.js";
import {
  cleanupTemp,
  prepareInboundMedia,
  type PreparedInboundMedia,
} from "./media.js";
import {
  dedupKey,
  isSelfMessage,
  parseInbound,
  replyConversation,
  safePreview,
  shouldRespondToGroup,
  stripLeadingMention,
  type ParsedInbound,
} from "./protocol.js";
import { ReplyStream } from "./reply.js";
import type { PiSessionManager, SessionEntry } from "./sessions.js";

const DEDUP_TTL_MS = 5 * 60_000;
const DENIED_REPLY_COOLDOWN_MS = 5 * 60_000;
const USER_NAME_CACHE_MAX = 1000;
const GROUP_HISTORY_MAX = 200;
const GROUP_HISTORY_TEXT_MAX = 2000;
const QUOTE_TEXT_MAX = 2000;

class TurnTimeoutError extends Error {
  constructor() {
    super("turn timeout");
    this.name = "TurnTimeoutError";
  }
}

function isImageUnsupportedError(err: any): boolean {
  const message = String(err?.message ?? err ?? "");
  return /image|vision|multimodal|unsupported.*(content|input)|does not support/i.test(message);
}

export interface MessageBridgeOptions {
  config: WildfireConfig;
  logger: Logger;
  gateway: Gateway;
  sessions: PiSessionManager;
  access: AccessControl;
  /** 共享 ModelRuntime（/model list 用，可选）。 */
  modelRuntime?: any;
}

interface GroupHistoryEntry {
  sender: string;
  text: string;
  ts: number;
}

export class MessageBridge {
  private readonly config: WildfireConfig;
  private readonly logger: Logger;
  private readonly gateway: Gateway;
  private readonly sessions: PiSessionManager;
  private readonly access: AccessControl;
  private modelRuntime?: any;

  private readonly dedupSeen = new Map<string, number>();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly epochs = new Map<string, number>();
  private readonly queueDepth = new Map<string, number>();
  private readonly groupHistory = new Map<string, GroupHistoryEntry[]>();
  private readonly userNameCache = new Map<string, string>();
  private readonly deniedReplyAt = new Map<string, number>();

  constructor(options: MessageBridgeOptions) {
    this.config = options.config;
    this.logger = options.logger;
    this.gateway = options.gateway;
    this.sessions = options.sessions;
    this.access = options.access;
    this.modelRuntime = options.modelRuntime;
  }

  setModelRuntime(modelRuntime: any): void {
    this.modelRuntime = modelRuntime;
  }

  /** 网关推送入口（同步，内部异步处理并自行记录错误）。 */
  handleInbound(data: any): void {
    void this.process(data).catch((err: any) => {
      this.logger.error(`[wildfire] inbound processing failed: ${String(err?.stack ?? err)}`);
    });
  }

  private async process(data: any): Promise<void> {
    const msg = parseInbound(data);
    if (!msg) return;
    if (isSelfMessage(msg.sender, this.config.robotId)) return;

    const key = dedupKey(data);
    if (this.isDuplicate(key)) {
      this.logger.info(`[wildfire] duplicate message dropped: sender=${msg.sender} key=${msg.key}`);
      return;
    }

    const decision = this.access.authorize(msg.sender, msg.isGroup, msg.conversation.target);
    if (!decision.allowed) {
      this.logger.info(
        `[wildfire] blocked by access control: sender=${msg.sender} key=${msg.key} reason=${decision.reason}`
      );
      await this.replyDenied(msg);
      return;
    }

    const robotName = this.access.getRobotName();
    const text = msg.isGroup ? stripLeadingMention(msg.text, robotName) : msg.text;
    const isCommand = looksLikeCommand(text);

    if (msg.isGroup) this.recordGroupHistory(msg);

    if (isCommand) {
      await this.runCommand(msg);
      return;
    }

    if (
      msg.isGroup &&
      !shouldRespondToGroup(text, {
        mentionedType: msg.mentionedType,
        mentionedTarget: msg.mentionedUids,
      } as any, this.config)
    ) {
      this.logger.debug(
        `[wildfire] group message ignored (not mentioned): group=${msg.conversation.target} sender=${msg.sender}`
      );
      return;
    }

    if (!this.access.checkRateLimit(msg.key, msg.isGroup)) {
      this.logger.info(`[wildfire] rate limited: key=${msg.key}`);
      await this.gateway.sendText(
        replyConversation(msg.conversation, msg.sender),
        "请求过于频繁，请稍后再试"
      );
      return;
    }

    this.logger.info(
      `[wildfire] inbound: sender=${msg.sender} type=${msg.payloadType} key=${msg.key} text=${safePreview(text)}`
    );
    this.enqueue(msg);
  }

  private isDuplicate(key: string): boolean {
    const now = Date.now();
    const seenAt = this.dedupSeen.get(key);
    if (seenAt !== undefined && now - seenAt < DEDUP_TTL_MS) return true;
    this.dedupSeen.set(key, now);
    if (this.dedupSeen.size > 5000) {
      for (const [k, ts] of this.dedupSeen) {
        if (now - ts >= DEDUP_TTL_MS) this.dedupSeen.delete(k);
      }
    }
    return false;
  }

  private async replyDenied(msg: ParsedInbound): Promise<void> {
    // 群聊静默（避免在群里刷屏）；私聊按冷却时间提示一次。
    if (msg.isGroup) return;
    const now = Date.now();
    const last = this.deniedReplyAt.get(msg.sender) ?? 0;
    if (now - last < DENIED_REPLY_COOLDOWN_MS) return;
    this.deniedReplyAt.set(msg.sender, now);
    await this.gateway.sendText(
      replyConversation(msg.conversation, msg.sender),
      this.config.deniedMessage
    );
  }

  private recordGroupHistory(msg: ParsedInbound): void {
    const key = msg.key;
    const list = this.groupHistory.get(key) ?? [];
    list.push({ sender: msg.sender, text: msg.text, ts: msg.timestamp });
    while (list.length > GROUP_HISTORY_MAX) list.shift();
    this.groupHistory.set(key, list);
  }

  private async runCommand(msg: ParsedInbound): Promise<void> {
    const context: CommandContext = {
      config: this.config,
      logger: this.logger,
      access: this.access,
      sessions: this.sessions,
      gateway: this.gateway,
      modelRuntime: this.modelRuntime,
      abortTurn: (key, reason) => this.abortTurn(key, reason),
      queueLength: (key) => this.queueDepth.get(key) ?? 0,
    };
    try {
      const handled = await handleCommand(msg, context);
      if (!handled) {
        this.logger.debug(`[wildfire] unhandled command text: ${safePreview(msg.text)}`);
      }
    } catch (err: any) {
      this.logger.error(`[wildfire] command failed: ${String(err?.message ?? err)}`);
      await this.gateway.sendText(
        replyConversation(msg.conversation, msg.sender),
        `命令执行失败：${String(err?.message ?? err)}`
      );
    }
  }

  /** 单会话串行队列：同一会话的回合严格顺序执行。 */
  private enqueue(msg: ParsedInbound): void {
    const key = msg.key;
    const epoch = this.epochs.get(key) ?? 0;
    this.queueDepth.set(key, (this.queueDepth.get(key) ?? 0) + 1);

    const previous = this.chains.get(key) ?? Promise.resolve();
    const task = previous
      .catch(() => {})
      .then(async () => {
        if ((this.epochs.get(key) ?? 0) !== epoch) {
          this.logger.info(`[wildfire] queued turn skipped (cancelled): key=${key}`);
          return;
        }
        await this.runTurn(msg);
      })
      .catch((err: any) => {
        this.logger.error(`[wildfire] turn crashed: ${String(err?.stack ?? err)}`);
      })
      .finally(() => {
        const depth = (this.queueDepth.get(key) ?? 1) - 1;
        if (depth <= 0) this.queueDepth.delete(key);
        else this.queueDepth.set(key, depth);
        if (this.chains.get(key) === task) this.chains.delete(key);
      });
    this.chains.set(key, task);
  }

  private async runTurn(msg: ParsedInbound): Promise<void> {
    const key = msg.key;
    const replyConv = replyConversation(msg.conversation, msg.sender);
    let entry: SessionEntry;
    try {
      entry = await this.sessions.acquire(key);
    } catch (err: any) {
      this.logger.error(`[wildfire] failed to create pi session: ${String(err?.stack ?? err)}`);
      await this.gateway.sendText(
        replyConv,
        `⚠️ 无法创建 Pi 会话：${String(err?.message ?? err)}\n请检查 Pi 的模型凭据配置（pi /login 或 ~/.pi/agent/auth.json）。`
      );
      return;
    }

    const stream = new ReplyStream({
      sender: this.gateway,
      conversation: replyConv,
      config: this.config,
      logger: this.logger,
    });
    this.sessions.setActiveStream(key, stream);

    let prepared: PreparedInboundMedia | null = null;
    try {
      await stream.start();
      prepared = await this.prepareMedia(msg);
      const promptText = await this.buildPrompt(msg, prepared);
      this.logger.info(
        `[wildfire] turn start: key=${key} sender=${msg.sender} promptLen=${promptText.length} images=${
          prepared?.images?.length ?? 0
        }`
      );
      try {
        await this.invokePrompt(entry, promptText, prepared?.images);
      } catch (err: any) {
        if (err instanceof TurnTimeoutError) {
          this.logger.warn(`[wildfire] turn timeout: key=${key}`);
          await stream.cancel("⏰ 回合超时已取消");
          return;
        }
        if (prepared?.images?.length && prepared.tempPath && isImageUnsupportedError(err)) {
          this.logger.warn(
            `[wildfire] model rejected image input, retrying with local path: ${String(
              err?.message ?? err
            ).slice(0, 200)}`
          );
          await this.invokePrompt(
            entry,
            `[图片] 本地路径: ${prepared.tempPath}\n\n${promptText}`,
            undefined
          );
        } else {
          throw err;
        }
      }
      await stream.finish();
    } catch (err: any) {
      this.logger.error(`[wildfire] turn failed: key=${key} err=${String(err?.message ?? err)}`);
      await stream.fail(err);
    } finally {
      this.sessions.setActiveStream(key, undefined);
      this.sessions.markUsed(key);
      cleanupTemp(prepared?.tempPath);
    }
  }

  private async invokePrompt(
    entry: SessionEntry,
    text: string,
    images?: Array<{ type: "image"; data: string; mimeType: string }>
  ): Promise<void> {
    const timeoutMs = this.config.turnTimeoutMs;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        void Promise.resolve(entry.session.abort()).catch(() => {});
      }, timeoutMs);
      timer.unref?.();
    }
    try {
      await entry.session.prompt(text, images && images.length > 0 ? { images } : undefined);
    } catch (err: any) {
      if (timedOut) throw new TurnTimeoutError();
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (timedOut) throw new TurnTimeoutError();
  }

  private async prepareMedia(msg: ParsedInbound): Promise<PreparedInboundMedia | null> {
    if (!msg.mediaUrl) return null;
    return prepareInboundMedia({
      mediaUrl: msg.mediaUrl,
      payloadType: msg.payloadType,
      mediaName: msg.mediaName,
      downloadDir: this.config.media.downloadDir,
      policy: this.config.media,
      maxBytes: this.config.media.maxBytes,
      logger: this.logger,
    });
  }

  /** 组装交给 Pi 的提示词：发送者/群上下文/@/引用 + 正文 + 媒体说明。 */
  private async buildPrompt(
    msg: ParsedInbound,
    prepared: PreparedInboundMedia | null
  ): Promise<string> {
    const parts: string[] = [];

    if (msg.isGroup) {
      const name = await this.resolveUserName(msg.sender);
      parts.push(`[野火IM 群聊消息] 发送者: ${name ? `${name}(${msg.sender})` : msg.sender}`);
      if (msg.mentionedType === 2) {
        parts.push("[本条消息 @了所有人]");
      } else if (msg.mentionedType === 1 && msg.mentionedUids.length > 0) {
        parts.push(`[本条消息 @了：${msg.mentionedUids.join(", ")}]`);
      }
      const history = this.formatGroupHistory(msg);
      if (history) parts.push(history);
    }

    const quoteText = await this.resolveQuoteText(msg);
    if (quoteText) parts.push(quoteText);

    let body = (prepared?.text ?? msg.text ?? "").trim();
    if (!body) body = prepared?.images?.length ? "[图片]" : "[空消息]";
    parts.push(body);

    return parts.join("\n");
  }

  private formatGroupHistory(msg: ParsedInbound): string | null {
    const limit = this.config.groupContextLimit;
    if (limit <= 0) return null;
    const list = this.groupHistory.get(msg.key);
    if (!list || list.length <= 1) return null;
    // 去掉当前消息（recordGroupHistory 已把当前消息放进缓冲）。
    const prior = list.filter(
      (item) =>
        !(
          item.ts === msg.timestamp &&
          item.sender === msg.sender &&
          item.text === msg.text
        )
    );
    const recent = prior.slice(-limit);
    if (recent.length === 0) return null;
    const lines = recent.map((item) => {
      const ts = new Date(item.ts).toLocaleTimeString("zh-CN", { hour12: false });
      const text = item.text.replace(/\s+/g, " ").slice(0, GROUP_HISTORY_TEXT_MAX);
      return `- ${ts} ${item.sender}: ${text}`;
    });
    return `[触发本次回复前的群聊最近 ${recent.length} 条消息（仅作上下文，不要把整段复述给用户）]\n${lines.join("\n")}`;
  }

  private async resolveQuoteText(msg: ParsedInbound): Promise<string | null> {
    const quote = msg.quote;
    if (!quote?.uid) return null;
    const client: any = this.gateway.getClient();
    if (client && typeof client.getMessage === "function") {
      try {
        const result: any = await client.getMessage(String(quote.uid));
        const data = result?.isSuccess?.() ? result.getResult?.() : undefined;
        const payload = data?.payload;
        const content = String(payload?.searchableContent ?? payload?.content ?? "").trim();
        if (content) {
          const label = payload?.type === 3 ? "[图片] " : payload?.type === 2 ? "[语音] " : "";
          return `[用户 ${msg.sender} 引用了 ${quote.name ?? quote.sender ?? "未知"} 的消息（uid=${quote.uid}）：\n${label}${content.slice(
            0,
            QUOTE_TEXT_MAX
          )}\n]`;
        }
      } catch (err: any) {
        this.logger.warn(`[wildfire] getMessage(quote uid=${quote.uid}) failed: ${String(err?.message ?? err)}`);
      }
    }
    const digest = quote.digest ?? "";
    if (!digest) return null;
    return `[用户 ${msg.sender} 引用了 ${quote.name ?? quote.sender ?? "未知"} 的消息（uid=${quote.uid}）：${
      digest.slice(0, QUOTE_TEXT_MAX)
    }]`;
  }

  private async resolveUserName(userId: string): Promise<string | undefined> {
    const cached = this.userNameCache.get(userId);
    if (cached !== undefined) return cached || undefined;
    const client: any = this.gateway.getClient();
    let name = "";
    if (client && typeof client.getUserInfo === "function") {
      try {
        const result: any = await client.getUserInfo(userId);
        const data = result?.isSuccess?.() ? result.getResult?.() : undefined;
        if (data) name = String(data.displayName || data.name || "");
      } catch {
        // 名字解析失败回退 uid
      }
    }
    if (this.userNameCache.size < USER_NAME_CACHE_MAX) this.userNameCache.set(userId, name);
    return name || undefined;
  }

  /** /stop、/new：递增 epoch（跳过队列中的回合）并中断当前回合。 */
  async abortTurn(key: string, reason?: string): Promise<void> {
    this.epochs.set(key, (this.epochs.get(key) ?? 0) + 1);
    const entry = this.sessions.get(key);
    if (entry?.activeStream) {
      await entry.activeStream.cancel("生成已取消").catch(() => {});
    }
    await this.sessions.abort(key);
    this.logger.info(`[wildfire] turn aborted: key=${key}${reason ? ` (${reason})` : ""}`);
  }

  queueLength(key: string): number {
    return this.queueDepth.get(key) ?? 0;
  }

  status(): Record<string, unknown> {
    return {
      sessions: this.sessions.list().length,
      queued: [...this.queueDepth.values()].reduce((total, value) => total + value, 0),
      access: this.access.status(),
    };
  }
}

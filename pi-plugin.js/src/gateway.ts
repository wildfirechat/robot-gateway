/**
 * robot-gateway 连接生命周期（单机器人账号）。
 *
 * 复用 `@wildfirechat/robot-gateway-client-sdk`：SDK 自带断线重连与鉴权；
 * 插件额外加一层看门狗，处理 SDK 的“僵尸连接”（TCP 还活着但鉴权丢失）——
 * 这种情况下所有请求都会本地失败，必须重建客户端。
 *
 * 同时实现 ReplyStream 需要的发送接口（文本流式消息 + 出站媒体上传）。
 */

import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  FileMessageContent,
  ImageMessageContent,
  MessageContentMediaType,
  TextMessageContent,
} from "@wildfirechat/server-sdk";
import { RobotServiceClient } from "@wildfirechat/robot-gateway-client-sdk";
import type { WildfireConfig } from "./config.js";
import type { Logger } from "./logger.js";
import {
  extractOutboundMedia,
  mimeFromExt,
  resolveAllowedLocalPath,
  type OutboundMedia,
} from "./media.js";
import type { ConversationRef } from "./protocol.js";
import type { StreamSender } from "./reply.js";
import type { StateStore } from "./state.js";

/** 凭据错误等不可恢复的失败：让进程以非零码退出，交给运维修正配置。 */
export class FatalGatewayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FatalGatewayError";
  }
}

export interface GatewayOptions {
  config: WildfireConfig;
  logger: Logger;
  store: StateStore;
}

const WATCHDOG_MS = 15_000;

export class Gateway implements StreamSender {
  private readonly config: WildfireConfig;
  private readonly logger: Logger;
  private readonly store: StateStore;
  private client?: RobotServiceClient;
  private connected = false;
  private stopping = false;
  private reconnecting = false;
  private watchdog?: NodeJS.Timeout;
  private messageHandler?: (data: any) => void;
  private owner?: string;
  private robotName?: string;

  constructor(options: GatewayOptions) {
    this.config = options.config;
    this.logger = options.logger;
    this.store = options.store;
  }

  setMessageHandler(handler: (data: any) => void): void {
    this.messageHandler = handler;
  }

  getClient(): RobotServiceClient | undefined {
    return this.client;
  }

  isConnected(): boolean {
    return this.connected && !!this.client;
  }

  isReady(): boolean {
    if (!this.client) return false;
    try {
      return this.client.isAuthenticated() === true;
    } catch {
      return false;
    }
  }

  getOwner(): string | undefined {
    return this.owner;
  }

  getRobotName(): string | undefined {
    return this.robotName;
  }

  async start(): Promise<void> {
    this.stopping = false;
    await this.connectWithRetry();
    this.watchdog = setInterval(() => {
      void this.runWatchdog();
    }, WATCHDOG_MS);
    this.watchdog.unref?.();
  }

  private async connectWithRetry(): Promise<void> {
    for (;;) {
      if (this.stopping) return;
      try {
        await this.connectOnce();
        return;
      } catch (err: any) {
        if (err instanceof FatalGatewayError) throw err;
        this.logger.warn(
          `[wildfire] gateway connect failed: ${String(err?.message ?? err)}; retrying in ${
            this.config.reconnectIntervalMs
          }ms`
        );
        await this.store.writeStatus({
          connected: false,
          robotId: this.config.robotId,
          gatewayUrl: this.config.gatewayUrl,
          error: String(err?.message ?? err),
        });
        await delay(this.config.reconnectIntervalMs, () => this.stopping);
      }
    }
  }

  private async connectOnce(): Promise<void> {
    this.releaseClient();
    const client = new RobotServiceClient(
      this.config.gatewayUrl,
      {
        onMessage: (message: any) => {
          try {
            this.messageHandler?.(message?.data);
          } catch (err: any) {
            this.logger.error(`[wildfire] message handler failed: ${String(err?.message ?? err)}`);
          }
        },
        onConnectionChanged: (isConnected: boolean) => {
          this.connected = isConnected;
          this.logger.info(`[wildfire] connection changed: ${isConnected}`);
          if (!isConnected) {
            void this.store.writeStatus({
              connected: false,
              robotId: this.config.robotId,
              gatewayUrl: this.config.gatewayUrl,
            });
          }
        },
        onError: (error: any) => {
          this.logger.warn(`[wildfire] gateway error: ${String(error?.message ?? error)}`);
        },
      },
      {
        timeout: this.config.requestTimeoutSeconds,
        reconnectInterval: this.config.reconnectIntervalMs,
        heartbeatInterval: this.config.heartbeatIntervalMs,
        platform: this.config.gatewayPlatform,
      }
    );

    const ok = await client.connect(
      this.config.robotId,
      this.config.robotSecret,
      this.config.requestTimeoutSeconds
    );
    if (!ok) {
      // 区分网络失败与鉴权失败：ws 已连上但仍未鉴权 = 密钥/机器人 ID 错误。
      const wsConnected = (client as any)?.connectionManager?.client?.connected === true;
      try {
        client.close();
      } catch {
        // ignore
      }
      if (wsConnected) {
        throw new FatalGatewayError(
          `机器人鉴权失败（robotId=${this.config.robotId}）：请检查 WILDFIRE_ROBOT_ID / WILDFIRE_ROBOT_SECRET / WILDFIRE_GATEWAY_URL`
        );
      }
      throw new Error("failed to connect to robot-gateway");
    }

    this.client = client;
    this.connected = true;
    this.logger.info(`[wildfire] connected as ${this.config.robotId} (${this.config.gatewayUrl})`);
    await this.store.writeStatus({
      connected: true,
      robotId: this.config.robotId,
      gatewayUrl: this.config.gatewayUrl,
    });

    // 读取机器人资料：owner 用于白名单放行，名字用于剥离群聊 @ 前缀。
    try {
      const profile = await client.getProfile();
      const result: any = profile && (profile as any).isSuccess?.() ? (profile as any).getResult?.() : undefined;
      if (result) {
        if (typeof result.owner === "string" && result.owner) this.owner = result.owner;
        const name = result.displayName || result.name;
        if (typeof name === "string" && name) this.robotName = name;
      }
      this.logger.info(
        `[wildfire] robot profile: name=${this.robotName ?? "-"} owner=${this.owner ?? "-"}`
      );
    } catch (err: any) {
      this.logger.warn(`[wildfire] failed to fetch robot profile: ${String(err?.message ?? err)}`);
    }
  }

  private async runWatchdog(): Promise<void> {
    if (this.stopping || this.reconnecting) return;
    if (this.isReady()) return;
    this.reconnecting = true;
    this.logger.warn("[wildfire] watchdog: gateway connection lost or unauthenticated, reconnecting");
    try {
      await this.connectOnce();
    } catch (err: any) {
      this.logger.error(`[wildfire] watchdog reconnect failed: ${String(err?.message ?? err)}`);
    } finally {
      this.reconnecting = false;
    }
  }

  /** 断开发送通道（流式/最终消息与出站媒体）。 */
  async send(conversation: ConversationRef, payload: any): Promise<boolean> {
    const client = this.client;
    if (!client) return false;
    try {
      const result = await client.sendMessage(conversation as any, payload);
      return !!(result && (result as any).isSuccess?.());
    } catch (err: any) {
      this.logger.warn(`[wildfire] send failed: ${String(err?.message ?? err)}`);
      return false;
    }
  }

  /** 上传并发送 agent 回复里的出站媒体标记。 */
  async sendOutboundMedia(
    conversation: ConversationRef,
    _text: string,
    media: OutboundMedia[]
  ): Promise<number> {
    const client = this.client;
    if (!client || !this.config.media.outboundEnabled) return 0;
    const allowedDirs = [
      this.config.workspace,
      this.config.workspaceDir,
      ...this.config.allowedRoots,
    ].filter(Boolean);
    let sent = 0;
    for (const item of media) {
      const safePath = await resolveAllowedLocalPath(item.path, allowedDirs, this.logger);
      if (!safePath) {
        this.logger.warn(`[wildfire] outbound media skipped (path rejected): ${item.path}`);
        continue;
      }
      try {
        const data = await readFile(safePath);
        const fileName = path.basename(safePath);
        const image = item.isImage;
        const mediaType = image ? MessageContentMediaType.Image : MessageContentMediaType.File;
        const mime = image ? mimeFromExt(fileName, "image/png") : "application/octet-stream";
        const uploaded: any = await (client as any).uploadFile(data, fileName, mediaType, mime);
        if (!uploaded || !uploaded.isSuccess?.()) {
          this.logger.warn(
            `[wildfire] outbound media upload failed: ${fileName} (${String(
              uploaded?.getMsg?.() ?? ""
            )})`
          );
          continue;
        }
        const remoteUrl = String(uploaded.getResult?.() ?? "");
        if (!remoteUrl) continue;
        let payload: any;
        if (image) {
          payload = new ImageMessageContent(null, remoteUrl, null).encode();
        } else {
          const size = (await stat(safePath)).size;
          payload = new FileMessageContent(null, remoteUrl, fileName, size).encode();
        }
        const result: any = await client.sendMessage(conversation as any, payload);
        if (result?.isSuccess?.()) {
          sent += 1;
          continue;
        }
        this.logger.warn(`[wildfire] outbound media send failed: ${fileName}`);
      } catch (err: any) {
        this.logger.warn(
          `[wildfire] outbound media error for ${item.path}: ${String(err?.message ?? err)}`
        );
      }
    }
    return sent;
  }

  /** 纯文本回复（命令响应等，不走流式气泡）。 */
  async sendText(conversation: ConversationRef, text: string): Promise<boolean> {
    const client = this.client;
    if (!client) return false;
    try {
      const content = new TextMessageContent();
      content.content = text;
      const result: any = await client.sendMessage(conversation as any, content.encode());
      return !!result?.isSuccess?.();
    } catch {
      return false;
    }
  }

  /** 从 agent 文本里提取出站媒体标记（供命令/测试使用）。 */
  static parseOutboundMarkers(text: string) {
    return extractOutboundMedia(text);
  }

  private releaseClient(): void {
    if (this.client) {
      try {
        this.client.close();
      } catch {
        // ignore
      }
      this.client = undefined;
    }
    this.connected = false;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = undefined;
    }
    this.releaseClient();
    await this.store.writeStatus({ connected: false, robotId: this.config.robotId, error: "stopped" });
    this.logger.info("[wildfire] gateway stopped");
  }
}

function delay(ms: number, isStopping: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(check);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    const check = setInterval(() => {
      if (isStopping()) finish();
    }, 200);
    check.unref?.();
  });
}

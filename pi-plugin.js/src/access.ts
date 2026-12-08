/**
 * 访问控制：白名单（fail-closed）+ 管理员 + 滑动窗口限流。
 *
 * 设计取舍（与 DSH 插件“默认放行”相反，与 Hermes 适配器一致）：
 *  - 默认只允许机器人 owner 私聊；
 *  - 群聊必须在 WILDFIRE_ALLOWED_GROUPS 中显式列出（owner 也不能绕过群白名单）；
 *  - WILDFIRE_ALLOW_ALL_USERS=true 仅用于开发/受控环境，一次性放行所有私聊与群聊；
 *  - 限流按会话键做 60s 滑动窗口（私聊按发送者，群聊按群）。
 */

import type { WildfireConfig } from "./config.js";
import type { Logger } from "./logger.js";

export interface AuthDecision {
  allowed: boolean;
  reason: string;
}

export class AccessControl {
  private readonly config: WildfireConfig;
  private readonly logger?: Logger;
  private owner?: string;
  private robotName?: string;
  private readonly windows = new Map<string, number[]>();

  constructor(config: WildfireConfig, logger?: Logger) {
    this.config = config;
    this.logger = logger;
  }

  setOwner(owner: string | undefined): void {
    this.owner = owner;
    this.logger?.info(`[wildfire] robot owner: ${owner ?? "unknown"}`);
  }

  getOwner(): string | undefined {
    return this.owner;
  }

  setRobotName(name: string | undefined): void {
    this.robotName = name;
  }

  getRobotName(): string | undefined {
    return this.robotName;
  }

  isAdmin(sender: string): boolean {
    if (!sender) return false;
    if (this.owner && sender === this.owner) return true;
    return this.config.adminUsers.includes(sender);
  }

  /**
   * @param sender 发送者 userId
   * @param isGroup 群/频道会话
   * @param target 群 id（私聊时传发送者/机器人 id 均可）
   */
  authorize(sender: string, isGroup: boolean, target: string): AuthDecision {
    const config = this.config;
    if (config.allowAllUsers) {
      return { allowed: true, reason: "allow-all" };
    }
    if (!sender) return { allowed: false, reason: "missing-sender" };

    if (isGroup) {
      if (!config.allowedGroups.includes(target)) {
        return { allowed: false, reason: "group-not-allowed" };
      }
      if (config.groupAllowedUsers.length > 0) {
        if (this.isAdmin(sender)) return { allowed: true, reason: "group-admin" };
        if (!config.groupAllowedUsers.includes(sender)) {
          return { allowed: false, reason: "group-sender-not-allowed" };
        }
      }
      return { allowed: true, reason: "group-allowed" };
    }

    if (this.owner && sender === this.owner) {
      return { allowed: true, reason: "owner" };
    }
    if (config.allowedUsers.includes(sender)) {
      return { allowed: true, reason: "user-allowed" };
    }
    return { allowed: false, reason: "private-user-not-allowed" };
  }

  /**
   * 滑动窗口限流；返回 true 表示允许。
   * 0 表示关闭限流。
   */
  checkRateLimit(key: string, isGroup: boolean): boolean {
    const limit = isGroup ? this.config.groupRateLimitPerMinute : this.config.rateLimitPerMinute;
    if (limit <= 0) return true;
    const now = Date.now();
    const window = (this.windows.get(key) ?? []).filter((ts) => now - ts < 60_000);
    if (window.length >= limit) {
      this.windows.set(key, window);
      return false;
    }
    window.push(now);
    this.windows.set(key, window);
    // 防御性清理：偶尔清空过期计数，避免 map 无限增长。
    if (this.windows.size > 10_000) {
      for (const [k, timestamps] of this.windows) {
        const live = timestamps.filter((ts) => now - ts < 60_000);
        if (live.length === 0) this.windows.delete(k);
        else this.windows.set(k, live);
      }
    }
    return true;
  }

  status(): Record<string, unknown> {
    return {
      owner: this.owner ?? null,
      admins: this.config.adminUsers.length,
      allowAllUsers: this.config.allowAllUsers,
      allowedUsers: this.config.allowedUsers.length,
      allowedGroups: this.config.allowedGroups.length,
      groupAllowedUsers: this.config.groupAllowedUsers.length,
    };
  }
}

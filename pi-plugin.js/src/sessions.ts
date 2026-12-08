/**
 * IM 会话 → Pi AgentSession 的生命周期管理。
 *
 * 每个野火会话（私聊按用户、群聊按群）对应一个独立的 Pi 会话，互不污染上下文；
 * 会话由 `PiSessionFactory` 创建（生产环境走 Pi SDK，测试注入假实现）。
 * 会话映射持久化在 StateStore，进程重启后可恢复（`SessionManager.open`）。
 *
 * 与 dsh 插件一致的语义：
 *  - 一个会话同一时刻只跑一个回合（由 bridge 的会话队列保证）；
 *  - 空闲超时 / 超过上限时回收会话，Pi 的会话文件仍保留，下次可恢复；
 *  - 事件订阅在创建时绑定一次，按当前回合把事件转发给 ReplyStream。
 */

import type { WildfireConfig } from "./config.js";
import type { Logger } from "./logger.js";
import { resolveWorkspace } from "./config.js";
import type { ReplyStream } from "./reply.js";
import type { StateStore } from "./state.js";

export interface PiImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export interface PiPromptOptions {
  images?: PiImageContent[];
  streamingBehavior?: "steer" | "followUp";
}

export interface PiModelRef {
  provider?: string;
  id?: string;
  name?: string;
}

export interface PiContextUsage {
  tokens?: number;
  contextWindow?: number;
  percent?: number | null;
}

/** 插件依赖的最小 Pi 会话接口（真实实现是 SDK 的 AgentSession）。 */
export interface PiSessionLike {
  prompt(text: string, options?: PiPromptOptions): Promise<unknown>;
  subscribe(listener: (event: any) => void): () => void;
  abort(): Promise<void> | void;
  waitForIdle?(): Promise<void>;
  dispose(): void;
  model?: PiModelRef;
  modelRuntime?: any;
  sessionManager?: {
    getSessionId?(): string;
    getSessionFile?(): string | undefined;
    getCwd?(): string;
  };
  getContextUsage?(): PiContextUsage | undefined;
  setModel?(model: any): Promise<void> | void;
}

export interface PiSessionFactoryArgs {
  key: string;
  workspace: string;
  sessionId?: string;
  sessionFile?: string;
}

export type PiSessionFactory = (args: PiSessionFactoryArgs) => Promise<PiSessionLike>;

export interface SessionEntry {
  key: string;
  workspace: string;
  session: PiSessionLike;
  createdAt: number;
  lastUsed: number;
  turnCount: number;
  activeStream?: ReplyStream;
}

export interface PiSessionManagerOptions {
  config: WildfireConfig;
  logger: Logger;
  store: StateStore;
  factory: PiSessionFactory;
}

export class PiSessionManager {
  private readonly config: WildfireConfig;
  private readonly logger: Logger;
  private readonly store: StateStore;
  private readonly factory: PiSessionFactory;
  private readonly entries = new Map<string, SessionEntry>();
  private readonly unsubscribers = new Map<string, () => void>();
  private readonly creating = new Map<string, Promise<SessionEntry>>();
  private sweeper?: NodeJS.Timeout;

  constructor(options: PiSessionManagerOptions) {
    this.config = options.config;
    this.logger = options.logger;
    this.store = options.store;
    this.factory = options.factory;
  }

  start(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => this.sweepIdle(), 60_000);
    this.sweeper.unref?.();
  }

  /** 取得（必要时创建/恢复）会话。 */
  async acquire(key: string): Promise<SessionEntry> {
    const existing = this.entries.get(key);
    if (existing) {
      existing.lastUsed = Date.now();
      return existing;
    }
    const inflight = this.creating.get(key);
    if (inflight) return inflight;

    const creation = (async () => {
      await this.evictIfNeeded();
      const record = this.store.sessionFor(key);
      const workspace = record?.workspace ? record.workspace : resolveWorkspace(this.config, key);
      const session = await this.factory({
        key,
        workspace,
        sessionId: record?.sessionId,
        sessionFile: record?.sessionFile,
      });
      const entry: SessionEntry = {
        key,
        workspace,
        session,
        createdAt: Date.now(),
        lastUsed: Date.now(),
        turnCount: 0,
      };
      const unsubscribe = session.subscribe((event) => {
        entry.activeStream?.handleEvent(event);
      });
      this.unsubscribers.set(key, unsubscribe);
      this.entries.set(key, entry);
      const sessionId = session.sessionManager?.getSessionId?.() ?? record?.sessionId ?? "";
      this.store.setSession(key, {
        sessionId,
        workspace,
        sessionFile: session.sessionManager?.getSessionFile?.(),
        updatedAt: Date.now(),
        title: record?.title,
      });
      this.logger.info(
        `[wildfire] pi session ready: key=${key} workspace=${workspace} session=${sessionId || "(new)"}`
      );
      return entry;
    })();
    this.creating.set(key, creation);
    try {
      return await creation;
    } finally {
      this.creating.delete(key);
    }
  }

  get(key: string): SessionEntry | undefined {
    return this.entries.get(key);
  }

  /** 回合结束：刷新使用时间并同步会话文件路径。 */
  markUsed(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.lastUsed = Date.now();
    entry.turnCount += 1;
    entry.activeStream = undefined;
    const sessionId = entry.session.sessionManager?.getSessionId?.();
    if (sessionId) {
      this.store.setSession(key, {
        sessionId,
        workspace: entry.workspace,
        sessionFile: entry.session.sessionManager?.getSessionFile?.(),
        updatedAt: Date.now(),
      });
    }
  }

  setActiveStream(key: string, stream: ReplyStream | undefined): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.activeStream = stream;
  }

  /** 丢弃当前会话（/new），下次 acquire 会创建全新 Pi 会话。 */
  async reset(key: string): Promise<void> {
    const entry = this.entries.get(key);
    if (entry) {
      try {
        entry.session.dispose();
      } catch (err: any) {
        this.logger.warn(`[wildfire] session dispose failed: ${String(err?.message ?? err)}`);
      }
      this.entries.delete(key);
    }
    this.unsubscribers.get(key)?.();
    this.unsubscribers.delete(key);
    this.store.removeSession(key);
    this.logger.info(`[wildfire] pi session reset: key=${key}`);
  }

  /** 中断会话当前回合。 */
  async abort(key: string): Promise<boolean> {
    const entry = this.entries.get(key);
    if (!entry) return false;
    try {
      await entry.session.abort();
      return true;
    } catch (err: any) {
      this.logger.warn(`[wildfire] session abort failed: ${String(err?.message ?? err)}`);
      return false;
    }
  }

  private sweepIdle(): void {
    const now = Date.now();
    for (const [key, entry] of this.entries) {
      if (entry.activeStream) continue;
      if (now - entry.lastUsed < this.config.sessionIdleMs) continue;
      void this.disposeEntry(key, "idle");
    }
  }

  private async evictIfNeeded(): Promise<void> {
    if (this.entries.size < this.config.maxSessions) return;
    let oldest: SessionEntry | undefined;
    for (const entry of this.entries.values()) {
      if (entry.activeStream) continue;
      if (!oldest || entry.lastUsed < oldest.lastUsed) oldest = entry;
    }
    if (!oldest) {
      this.logger.warn(
        `[wildfire] session limit reached (${this.config.maxSessions}) and no idle session to evict; creating anyway`
      );
      return;
    }
    await this.disposeEntry(oldest.key, "lru");
  }

  private async disposeEntry(key: string, reason: string): Promise<void> {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.unsubscribers.get(key)?.();
    this.unsubscribers.delete(key);
    this.entries.delete(key);
    try {
      entry.session.dispose();
    } catch {
      // best effort
    }
    this.logger.info(`[wildfire] pi session disposed (${reason}): key=${key}`);
  }

  async disposeAll(): Promise<void> {
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = undefined;
    }
    for (const key of [...this.entries.keys()]) {
      await this.disposeEntry(key, "shutdown");
    }
  }

  status(key: string): Record<string, unknown> | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const usage = entry.session.getContextUsage?.();
    return {
      key,
      workspace: entry.workspace,
      sessionId: entry.session.sessionManager?.getSessionId?.(),
      sessionFile: entry.session.sessionManager?.getSessionFile?.(),
      model: entry.session.model
        ? `${entry.session.model.provider ?? "?"}/${entry.session.model.id ?? "?"}`
        : undefined,
      turns: entry.turnCount,
      busy: !!entry.activeStream,
      context: usage ?? undefined,
    };
  }

  list(): string[] {
    return [...this.entries.keys()];
  }
}

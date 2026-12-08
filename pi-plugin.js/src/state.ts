/**
 * 轻量持久化：会话映射（IM 会话键 → Pi session id / session 文件）与网关状态文件。
 *
 * 会话映射是插件重启后恢复上下文的关键：Pi 的会话文件落在
 * `<stateDir>/sessions/`，映射文件 `sessions.json` 记录每个 IM 会话使用了哪个
 * Pi session。写入采用防抖 + tmp/rename 原子替换，避免进程被杀时写坏 JSON。
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "./logger.js";

export interface SessionRecord {
  sessionId: string;
  /** Pi 会话文件绝对路径（首次落盘后才有）。 */
  sessionFile?: string;
  workspace: string;
  updatedAt: number;
  title?: string;
}

interface StateFile {
  version: 1;
  sessions: Record<string, SessionRecord>;
}

export class StateStore {
  readonly stateDir: string;
  private readonly logger?: Logger;
  private readonly statusFile: string;
  private loaded = false;
  private sessions: Record<string, SessionRecord> = {};
  private saveTimer?: NodeJS.Timeout;
  private flushing?: Promise<void>;

  constructor(stateDir: string, logger?: Logger, statusFile?: string) {
    this.stateDir = path.resolve(stateDir);
    this.logger = logger;
    this.statusFile = statusFile
      ? path.resolve(statusFile)
      : path.join(this.stateDir, "gateway-status.json");
  }

  get sessionsDir(): string {
    return path.join(this.stateDir, "sessions");
  }

  get mediaDir(): string {
    return path.join(this.stateDir, "media");
  }

  private get stateFile(): string {
    return path.join(this.stateDir, "sessions.json");
  }

  async init(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    await mkdir(this.sessionsDir, { recursive: true });
    await mkdir(this.mediaDir, { recursive: true });
    try {
      const raw = await readFile(this.stateFile, "utf8");
      const parsed = JSON.parse(raw) as Partial<StateFile>;
      if (parsed && typeof parsed === "object" && parsed.sessions && typeof parsed.sessions === "object") {
        for (const [key, record] of Object.entries(parsed.sessions)) {
          if (
            record &&
            typeof record === "object" &&
            typeof (record as SessionRecord).sessionId === "string" &&
            (record as SessionRecord).sessionId
          ) {
            this.sessions[key] = record as SessionRecord;
          }
        }
        this.logger?.info(
          `[wildfire] loaded ${Object.keys(this.sessions).length} session mapping(s) from ${this.stateFile}`
        );
      }
    } catch (err: any) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        this.logger?.warn(`[wildfire] failed to load session state: ${String(err?.message ?? err)}`);
      }
    }
  }

  sessionFor(key: string): SessionRecord | undefined {
    return this.sessions[key];
  }

  setSession(key: string, record: SessionRecord): void {
    this.sessions[key] = { ...record, updatedAt: Date.now() };
    this.scheduleSave();
  }

  removeSession(key: string): void {
    if (this.sessions[key]) {
      delete this.sessions[key];
      this.scheduleSave();
    }
  }

  allSessions(): Record<string, SessionRecord> {
    return { ...this.sessions };
  }

  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.flush().catch(() => {});
    }, 500);
    this.saveTimer.unref?.();
  }

  /** 立即落盘（防抖窗口内调用也保证写入）。 */
  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    if (this.flushing) return this.flushing;
    this.flushing = (async () => {
      const data: StateFile = { version: 1, sessions: this.sessions };
      const tmp = `${this.stateFile}.tmp`;
      try {
        await mkdir(this.stateDir, { recursive: true });
        await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
        await rename(tmp, this.stateFile);
      } catch (err: any) {
        this.logger?.warn(`[wildfire] failed to persist session state: ${String(err?.message ?? err)}`);
      } finally {
        this.flushing = undefined;
      }
    })();
    return this.flushing;
  }

  /** 写网关状态文件（供运维/健康检查读取，失败不影响主流程）。 */
  async writeStatus(data: Record<string, unknown>): Promise<void> {
    try {
      const payload = { updatedAt: Date.now(), ...data };
      await mkdir(path.dirname(this.statusFile), { recursive: true });
      await writeFile(this.statusFile, JSON.stringify(payload, null, 2), { mode: 0o600 });
    } catch (err: any) {
      this.logger?.warn(`[wildfire] failed to write gateway status: ${String(err?.message ?? err)}`);
    }
  }
}

/**
 * Environment-driven configuration for the WildFire IM ↔ Pi bridge.
 *
 * All settings come from `WILDFIRE_*` environment variables so that the daemon
 * has a single source of truth (same convention as the Hermes adapter). The
 * parser is pure and exported separately from process.env for testability.
 */

import os from "node:os";
import path from "node:path";
import type { LogLevel } from "./logger.js";
import {
  normalizePolicy,
  type MediaUrlPolicy,
  type ResolvedMediaUrlPolicy,
} from "./mediaPolicy.js";

export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(
      "野火 Pi 插件配置错误:\n" +
        problems.map((p) => "  - " + p).join("\n")
    );
    this.name = "ConfigError";
    this.problems = problems;
  }
}

export type WorkspaceMode = "global" | "per-session" | "mapped";

export interface ResolvedMediaConfig extends ResolvedMediaUrlPolicy {
  /** 入站媒体下载大小上限（字节）。 */
  maxBytes: number;
  /** 媒体下载目录。 */
  downloadDir: string;
  /** 是否允许 agent 通过 `[file:path]` / `[image:path]` 标记发送本地文件。 */
  outboundEnabled: boolean;
}

export interface WildfireConfig {
  // --- 网关 / 机器人 ---
  gatewayUrl: string;
  robotId: string;
  robotSecret: string;
  gatewayPlatform?: number;
  reconnectIntervalMs: number;
  requestTimeoutSeconds: number;
  heartbeatIntervalMs: number;

  // --- Pi 运行环境 ---
  agentDir: string;
  stateDir: string;
  model?: string;
  thinkingLevel?: string;
  tools?: string[];
  noTools?: "all" | "builtin";
  excludeTools?: string[];

  // --- 工作目录 ---
  workspaceMode: WorkspaceMode;
  workspace: string;
  workspaceDir: string;
  workspaceMap: Record<string, string>;
  allowedRoots: string[];

  // --- 群聊触发策略 ---
  requireMention: boolean;
  groupKeywordTriggers: boolean;
  helpKeywords: string[];
  /** 触发时注入的群聊最近消息条数（0 = 关闭）。 */
  groupContextLimit: number;

  // --- 访问控制 ---
  allowedUsers: string[];
  allowedGroups: string[];
  groupAllowedUsers: string[];
  allowAllUsers: boolean;
  adminUsers: string[];
  deniedMessage: string;
  rateLimitPerMinute: number;
  groupRateLimitPerMinute: number;

  // --- 流式回复 ---
  streamThrottleMs: number;
  initialPlaceholder: string;
  noReplyToken: string;

  // --- 会话生命周期 ---
  sessionIdleMs: number;
  maxSessions: number;
  turnTimeoutMs: number;

  // --- 媒体 ---
  media: ResolvedMediaConfig;

  // --- 日志 / 状态 ---
  logLevel: LogLevel;
  logFile?: string;
  statusFile: string;
}

export function expandHome(value: string, home: string = os.homedir()): string {
  if (value === "~") return home;
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return value;
}

function readString(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const raw = env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readList(env: NodeJS.ProcessEnv, name: string): string[] {
  const raw = readString(env, name);
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function readBoolean(env: NodeJS.ProcessEnv, name: string, fallback: boolean, problems: string[]): boolean {
  const raw = readString(env, name);
  if (raw === undefined) return fallback;
  const normalized = raw.toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  problems.push(`${name} 需要是布尔值（true/false），当前为 "${raw}"`);
  return fallback;
}

function readInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  problems: string[],
  options: { min?: number; max?: number } = {}
): number {
  const raw = readString(env, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    problems.push(`${name} 需要是整数，当前为 "${raw}"`);
    return fallback;
  }
  if (options.min !== undefined && value < options.min) {
    problems.push(`${name} 不能小于 ${options.min}，当前为 ${value}`);
    return fallback;
  }
  if (options.max !== undefined && value > options.max) {
    problems.push(`${name} 不能大于 ${options.max}，当前为 ${value}`);
    return fallback;
  }
  return value;
}

function readJsonObject(
  env: NodeJS.ProcessEnv,
  name: string,
  problems: string[]
): Record<string, string> {
  const raw = readString(env, name);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      problems.push(`${name} 需要是 JSON 对象，例如 {"wildfire:group:g1":"/data/ws/g1"}`);
      return {};
    }
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string" && value.trim()) result[key.trim().toLowerCase()] = value.trim();
    }
    return result;
  } catch (err: any) {
    problems.push(`${name} 不是合法 JSON: ${String(err?.message ?? err)}`);
    return {};
  }
}

const LOG_LEVELS: LogLevel[] = ["debug", "info", "warn", "error"];
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const TOOL_SUPPRESSION = ["all", "builtin"];

/**
 * Parse configuration from an environment object. Throws ConfigError when any
 * required value is missing or malformed.
 */
export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): WildfireConfig {
  const problems: string[] = [];

  const gatewayUrl = readString(env, "WILDFIRE_GATEWAY_URL") ?? "ws://127.0.0.1:8884/robot/gateway";
  if (!/^wss?:\/\//i.test(gatewayUrl)) {
    problems.push(`WILDFIRE_GATEWAY_URL 需要是 ws:// 或 wss:// 地址，当前为 "${gatewayUrl}"`);
  }
  const robotId = readString(env, "WILDFIRE_ROBOT_ID") ?? "";
  if (!robotId) problems.push("缺少必填项 WILDFIRE_ROBOT_ID（野火机器人 ID）");
  const robotSecret = readString(env, "WILDFIRE_ROBOT_SECRET") ?? "";
  if (!robotSecret) problems.push("缺少必填项 WILDFIRE_ROBOT_SECRET（野火机器人密钥）");

  const stateDir = path.resolve(
    expandHome(readString(env, "WILDFIRE_STATE_DIR") ?? path.join(os.homedir(), ".pi", "wildfire"))
  );
  const agentDir = path.resolve(
    expandHome(readString(env, "WILDFIRE_AGENT_DIR") ?? path.join(os.homedir(), ".pi", "agent"))
  );

  const workspaceModeRaw = (readString(env, "WILDFIRE_WORKSPACE_MODE") ?? "global").toLowerCase();
  if (!["global", "per-session", "mapped"].includes(workspaceModeRaw)) {
    problems.push(
      `WILDFIRE_WORKSPACE_MODE 只能是 global / per-session / mapped，当前为 "${workspaceModeRaw}"`
    );
  }
  const workspaceMode = (["global", "per-session", "mapped"].includes(workspaceModeRaw)
    ? workspaceModeRaw
    : "global") as WorkspaceMode;
  const workspace = path.resolve(expandHome(readString(env, "WILDFIRE_WORKSPACE") ?? process.cwd()));
  const workspaceDir = path.resolve(
    expandHome(readString(env, "WILDFIRE_WORKSPACE_DIR") ?? path.join(stateDir, "workspaces"))
  );

  const thinkingLevel = readString(env, "WILDFIRE_THINKING_LEVEL");
  if (thinkingLevel && !THINKING_LEVELS.includes(thinkingLevel)) {
    problems.push(
      `WILDFIRE_THINKING_LEVEL 只能是 ${THINKING_LEVELS.join(" / ")}，当前为 "${thinkingLevel}"`
    );
  }
  const noToolsRaw = readString(env, "WILDFIRE_NO_TOOLS");
  if (noToolsRaw && !TOOL_SUPPRESSION.includes(noToolsRaw)) {
    problems.push(`WILDFIRE_NO_TOOLS 只能是 all / builtin，当前为 "${noToolsRaw}"`);
  }

  const logLevelRaw = (readString(env, "WILDFIRE_LOG_LEVEL") ?? "info").toLowerCase();
  if (!LOG_LEVELS.includes(logLevelRaw as LogLevel)) {
    problems.push(`WILDFIRE_LOG_LEVEL 只能是 ${LOG_LEVELS.join(" / ")}，当前为 "${logLevelRaw}"`);
  }

  const mediaPolicy: MediaUrlPolicy = {
    allowedHosts: readList(env, "WILDFIRE_MEDIA_ALLOWED_HOSTS"),
    allowPrivateHosts: readBoolean(env, "WILDFIRE_MEDIA_ALLOW_PRIVATE_HOSTS", true, problems),
    maxRedirects: readInteger(env, "WILDFIRE_MEDIA_MAX_REDIRECTS", 3, problems, { min: 0, max: 10 }),
  };
  const resolvedMedia = normalizePolicy(mediaPolicy);
  const media: ResolvedMediaConfig = {
    ...resolvedMedia,
    maxBytes: readInteger(env, "WILDFIRE_MEDIA_MAX_BYTES", 20 * 1024 * 1024, problems, {
      min: 1024,
      max: 512 * 1024 * 1024,
    }),
    downloadDir: path.resolve(
      expandHome(readString(env, "WILDFIRE_MEDIA_DOWNLOAD_DIR") ?? path.join(stateDir, "media"))
    ),
    outboundEnabled: readBoolean(env, "WILDFIRE_MEDIA_OUTBOUND_ENABLED", true, problems),
  };

  const config: WildfireConfig = {
    gatewayUrl,
    robotId,
    robotSecret,
    gatewayPlatform: readOptionalPlatform(env, problems),
    reconnectIntervalMs: readInteger(env, "WILDFIRE_RECONNECT_INTERVAL", 5000, problems, { min: 500 }),
    requestTimeoutSeconds: readInteger(env, "WILDFIRE_REQUEST_TIMEOUT", 30, problems, { min: 1 }),
    heartbeatIntervalMs: readInteger(env, "WILDFIRE_HEARTBEAT_INTERVAL", 60000, problems, { min: 5000 }),

    agentDir,
    stateDir,
    model: readString(env, "WILDFIRE_MODEL"),
    thinkingLevel,
    tools: readList(env, "WILDFIRE_TOOLS"),
    noTools: (noToolsRaw as "all" | "builtin" | undefined) ?? undefined,
    excludeTools: readList(env, "WILDFIRE_EXCLUDE_TOOLS"),

    workspaceMode,
    workspace,
    workspaceDir,
    workspaceMap: readJsonObject(env, "WILDFIRE_WORKSPACE_MAP", problems),
    allowedRoots: readList(env, "WILDFIRE_ALLOWED_ROOTS").map((item) =>
      path.resolve(expandHome(item))
    ),

    requireMention: readBoolean(env, "WILDFIRE_REQUIRE_MENTION", true, problems),
    groupKeywordTriggers: readBoolean(env, "WILDFIRE_GROUP_KEYWORD_TRIGGERS", false, problems),
    helpKeywords: (readString(env, "WILDFIRE_HELP_KEYWORDS") ?? "帮,请,分析,总结,怎么,如何")
      .split(",")
      .map((keyword) => keyword.trim())
      .filter(Boolean),
    groupContextLimit: readInteger(env, "WILDFIRE_GROUP_CONTEXT_LIMIT", 20, problems, {
      min: 0,
      max: 200,
    }),

    allowedUsers: readList(env, "WILDFIRE_ALLOWED_USERS"),
    allowedGroups: readList(env, "WILDFIRE_ALLOWED_GROUPS"),
    groupAllowedUsers: readList(env, "WILDFIRE_GROUP_ALLOWED_USERS"),
    allowAllUsers: readBoolean(env, "WILDFIRE_ALLOW_ALL_USERS", false, problems),
    adminUsers: readList(env, "WILDFIRE_ADMIN_USERS"),
    deniedMessage: readString(env, "WILDFIRE_DENIED_MESSAGE") ?? "不允许使用",
    rateLimitPerMinute: readInteger(env, "WILDFIRE_RATE_LIMIT_PER_MINUTE", 20, problems, { min: 0 }),
    groupRateLimitPerMinute: readInteger(env, "WILDFIRE_GROUP_RATE_LIMIT_PER_MINUTE", 60, problems, {
      min: 0,
    }),

    streamThrottleMs: readInteger(env, "WILDFIRE_STREAM_THROTTLE_MS", 300, problems, {
      min: 50,
      max: 10000,
    }),
    initialPlaceholder: readString(env, "WILDFIRE_INITIAL_PLACEHOLDER") ?? "…",
    noReplyToken: readString(env, "WILDFIRE_NO_REPLY_TOKEN") ?? "NO_REPLY",

    sessionIdleMs: readInteger(env, "WILDFIRE_SESSION_IDLE_MS", 24 * 60 * 60 * 1000, problems, {
      min: 60000,
    }),
    maxSessions: readInteger(env, "WILDFIRE_MAX_SESSIONS", 20, problems, { min: 1, max: 1000 }),
    turnTimeoutMs: readInteger(env, "WILDFIRE_TURN_TIMEOUT_MS", 0, problems, { min: 0 }),

    media,
    logLevel: (LOG_LEVELS.includes(logLevelRaw as LogLevel) ? logLevelRaw : "info") as LogLevel,
    logFile: readString(env, "WILDFIRE_LOG_FILE")
      ? path.resolve(expandHome(readString(env, "WILDFIRE_LOG_FILE")!))
      : undefined,
    statusFile: path.resolve(
      expandHome(readString(env, "WILDFIRE_STATUS_FILE") ?? path.join(stateDir, "gateway-status.json"))
    ),
  };

  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}

function readOptionalPlatform(env: NodeJS.ProcessEnv, problems: string[]): number | undefined {
  const raw = readString(env, "WILDFIRE_GATEWAY_PLATFORM");
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    problems.push(`WILDFIRE_GATEWAY_PLATFORM 需要是正整数，当前为 "${raw}"`);
    return undefined;
  }
  return value;
}

/** Safe, loggable summary (secret masked). */
export function describeConfig(config: WildfireConfig): Record<string, unknown> {
  return {
    gatewayUrl: config.gatewayUrl,
    robotId: config.robotId,
    robotSecret: config.robotSecret ? "***" : "",
    agentDir: config.agentDir,
    stateDir: config.stateDir,
    workspaceMode: config.workspaceMode,
    workspace: config.workspace,
    workspaceDir: config.workspaceDir,
    model: config.model ?? "(pi default)",
    thinkingLevel: config.thinkingLevel ?? "(pi default)",
    requireMention: config.requireMention,
    allowAllUsers: config.allowAllUsers,
    allowedUsers: config.allowedUsers.length,
    allowedGroups: config.allowedGroups.length,
    groupAllowedUsers: config.groupAllowedUsers.length,
    rateLimitPerMinute: config.rateLimitPerMinute,
    groupRateLimitPerMinute: config.groupRateLimitPerMinute,
    maxSessions: config.maxSessions,
    sessionIdleMs: config.sessionIdleMs,
    mediaOutboundEnabled: config.media.outboundEnabled,
    mediaAllowedHosts: config.media.allowedHosts,
    logLevel: config.logLevel,
  };
}

/**
 * Resolve the working directory for a conversation.
 *
 * - global: every conversation shares `workspace`
 * - per-session: `<workspaceDir>/<safe-key>`
 * - mapped: `workspaceMap[key]` with fallback to `workspace`
 *
 * When `allowedRoots` is non-empty the resolved directory must live inside one
 * of them (prefix check after path resolution); otherwise the global workspace
 * is used as a safe fallback.
 */
export function resolveWorkspace(config: WildfireConfig, key: string): string {
  let dir = config.workspace;
  if (config.workspaceMode === "per-session") {
    dir = path.join(config.workspaceDir, key.replace(/[^a-zA-Z0-9._-]+/g, "_"));
  } else if (config.workspaceMode === "mapped") {
    dir = config.workspaceMap[key.toLowerCase()] ?? config.workspace;
  }
  dir = path.resolve(dir);
  if (config.allowedRoots.length > 0) {
    const inside = config.allowedRoots.some((root) => {
      const resolved = path.resolve(root);
      return dir === resolved || dir.startsWith(resolved + path.sep);
    });
    if (!inside) {
      return path.resolve(config.workspace);
    }
  }
  return dir;
}
